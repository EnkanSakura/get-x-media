// ==UserScript==
// @name         X (Twitter) 动态图与视频下载器 (支持转 GIF)
// @name:en      X (Twitter) Video & GIF Downloader (with MP4 to GIF)
// @namespace    https://github.com/EnkanSakura/get-x-media
// @version      1.0.0
// @description  获取并下载 Twitter / X 上的动态图与视频，内置纯前端 GIF89a 编码器，支持将动态图及短视频一键转换为真实 .gif 文件，支持多分辨率选择与自定义转换参数。
// @description:en Fetch and download videos and animated GIFs from X (Twitter), with built-in client-side MP4-to-GIF converter and multi-resolution selection.
// @author       EnkanSakura
// @homepageURL  https://github.com/EnkanSakura/get-x-media
// @supportURL   https://github.com/EnkanSakura/get-x-media/issues
// @updateURL    https://raw.githubusercontent.com/EnkanSakura/get-x-media/main/x-media-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/EnkanSakura/get-x-media/main/x-media-downloader.user.js
// @match        https://x.com/*
// @match        https://twitter.com/*
// @match        https://mobile.x.com/*
// @match        https://mobile.twitter.com/*
// @icon         https://abs.twimg.com/favicons/twitter.3.ico
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @grant        unsafeWindow
// @connect      video.twimg.com
// @connect      pbs.twimg.com
// @connect      cdn.syndication.twimg.com
// @connect      api.fxtwitter.com
// @connect      x.com
// @connect      twitter.com
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  // ============================================================================
  // 1. Configuration & Persistence
  // ============================================================================

  const STORAGE_KEY = 'xmd_settings_v1';
  const DEFAULT_SETTINGS = {
    gifFps: 15,         // 10 | 12 | 15 | 20 | 24
    gifMaxWidth: 480,   // 0 (original) | 360 | 480 | 640 | 720
    gifDither: true,    // Bayer 4x4 ordered dithering
    gifMaxColors: 256,  // 64 | 128 | 256
  };

  function loadSettings() {
    try {
      if (typeof GM_getValue === 'function') {
        const raw = GM_getValue(STORAGE_KEY, null);
        if (raw && typeof raw === 'object') {
          return { ...DEFAULT_SETTINGS, ...raw };
        }
        if (typeof raw === 'string') {
          return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
        }
      }
    } catch (_) {
      // ignore storage errors
    }
    return { ...DEFAULT_SETTINGS };
  }

  function saveSettings(next) {
    settings = { ...DEFAULT_SETTINGS, ...next };
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(STORAGE_KEY, settings);
      }
    } catch (_) {
      // ignore storage errors
    }
  }

  let settings = loadSettings();

  // ============================================================================
  // 2. Pure-JS GIF89a Encoder (Median-Cut 555 + Bayer 4x4 + LZW)
  //    Zero external dependencies, zero Web Worker / CSP issues
  // ============================================================================

  const BAYER_4X4 = new Int8Array([
    -8,  0, -6,  2,
     4, -4,  6, -2,
    -5,  3, -7,  1,
     7, -1,  5, -3,
  ]);

  const LZW_HASH_SIZE = 5003; // Prime > 4096

  class ByteBuffer {
    constructor(initialCapacity = 65536) {
      this.buf = new Uint8Array(initialCapacity);
      this.pos = 0;
    }

    ensure(extra) {
      const needed = this.pos + extra;
      if (needed <= this.buf.length) return;
      let nextLen = this.buf.length * 2;
      while (nextLen < needed) nextLen *= 2;
      const next = new Uint8Array(nextLen);
      next.set(this.buf.subarray(0, this.pos));
      this.buf = next;
    }

    writeByte(b) {
      this.ensure(1);
      this.buf[this.pos++] = b & 0xff;
    }

    writeUint16LE(v) {
      this.ensure(2);
      this.buf[this.pos++] = v & 0xff;
      this.buf[this.pos++] = (v >>> 8) & 0xff;
    }

    writeBytes(arr) {
      this.ensure(arr.length);
      this.buf.set(arr, this.pos);
      this.pos += arr.length;
    }

    writeAscii(str) {
      this.ensure(str.length);
      for (let i = 0; i < str.length; i++) {
        this.buf[this.pos++] = str.charCodeAt(i) & 0xff;
      }
    }

    toUint8Array() {
      return this.buf.slice(0, this.pos);
    }
  }

  /**
   * Fast 5-5-5 bit histogram Median-Cut quantizer with optional Bayer 4x4 dithering.
   */
  class FrameQuantizer {
    constructor() {
      this.counts = new Uint32Array(32768);
      this.sumR = new Uint32Array(32768);
      this.sumG = new Uint32Array(32768);
      this.sumB = new Uint32Array(32768);
      this.lut = new Int16Array(32768);
    }

    quantize(rgba, width, height, maxColors = 256, useDither = true) {
      const pixelCount = width * height;
      const counts = this.counts;
      const sumR = this.sumR;
      const sumG = this.sumG;
      const sumB = this.sumB;
      counts.fill(0);
      sumR.fill(0);
      sumG.fill(0);
      sumB.fill(0);

      // 1. Build 5-5-5 color histogram
      const activeIndices = [];
      for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
        const r = rgba[p];
        const g = rgba[p + 1];
        const b = rgba[p + 2];
        const key = ((r >>> 3) << 10) | ((g >>> 3) << 5) | (b >>> 3);
        if (counts[key] === 0) activeIndices.push(key);
        counts[key]++;
        sumR[key] += r;
        sumG[key] += g;
        sumB[key] += b;
      }

      // 2. Median-cut boxes
      const createBox = (indices) => {
        let rMin = 31, rMax = 0;
        let gMin = 31, gMax = 0;
        let bMin = 31, bMax = 0;
        let total = 0;
        for (let i = 0; i < indices.length; i++) {
          const idx = indices[i];
          const r = (idx >>> 10) & 31;
          const g = (idx >>> 5) & 31;
          const b = idx & 31;
          if (r < rMin) rMin = r;
          if (r > rMax) rMax = r;
          if (g < gMin) gMin = g;
          if (g > gMax) gMax = g;
          if (b < bMin) bMin = b;
          if (b > bMax) bMax = b;
          total += counts[idx];
        }
        const rSpan = (rMax - rMin) * 2;
        const gSpan = (gMax - gMin) * 3;
        const bSpan = (bMax - bMin) * 1;
        let axis = 0;
        let maxSpan = rSpan;
        if (gSpan >= maxSpan) {
          axis = 1;
          maxSpan = gSpan;
        }
        if (bSpan > maxSpan) {
          axis = 2;
          maxSpan = bSpan;
        }
        return {
          indices,
          total,
          axis,
          score: indices.length > 1 ? maxSpan * Math.sqrt(total) : 0,
        };
      };

      const targetColors = Math.max(2, Math.min(256, maxColors));
      const boxes = [createBox(activeIndices)];

      while (boxes.length < targetColors) {
        let bestIdx = -1;
        let bestScore = 0;
        for (let i = 0; i < boxes.length; i++) {
          if (boxes[i].score > bestScore) {
            bestScore = boxes[i].score;
            bestIdx = i;
          }
        }
        if (bestIdx === -1) break;

        const box = boxes[bestIdx];
        const indices = box.indices;
        const axis = box.axis;
        if (axis === 0) {
          indices.sort((a, b) => ((a >>> 10) & 31) - ((b >>> 10) & 31));
        } else if (axis === 1) {
          indices.sort((a, b) => ((a >>> 5) & 31) - ((b >>> 5) & 31));
        } else {
          indices.sort((a, b) => (a & 31) - (b & 31));
        }

        const half = box.total / 2;
        let acc = 0;
        let splitAt = 1;
        for (let i = 0; i < indices.length - 1; i++) {
          acc += counts[indices[i]];
          if (acc >= half) {
            splitAt = i + 1;
            break;
          }
        }

        const left = indices.slice(0, splitAt);
        const right = indices.slice(splitAt);
        boxes.splice(bestIdx, 1, createBox(left), createBox(right));
      }

      // 3. Determine power-of-2 palette size (at least 4 entries so minCodeSize >= 2)
      const actualColors = boxes.length;
      let bitsPerPixel = 2;
      while ((1 << bitsPerPixel) < actualColors && bitsPerPixel < 8) {
        bitsPerPixel++;
      }
      const paletteSize = 1 << bitsPerPixel;
      const palette = new Uint8Array(paletteSize * 3);

      const lut = this.lut;
      lut.fill(-1);

      for (let i = 0; i < actualColors; i++) {
        const indices = boxes[i].indices;
        let tR = 0, tG = 0, tB = 0, tC = 0;
        for (let j = 0; j < indices.length; j++) {
          const idx = indices[j];
          tR += sumR[idx];
          tG += sumG[idx];
          tB += sumB[idx];
          tC += counts[idx];
          lut[idx] = i;
        }
        const pOff = i * 3;
        if (tC > 0) {
          palette[pOff] = Math.round(tR / tC);
          palette[pOff + 1] = Math.round(tG / tC);
          palette[pOff + 2] = Math.round(tB / tC);
        }
      }

      // 4. Nearest color lookup helper (cached in 5-5-5 LUT)
      const findNearest = (key, r8, g8, b8) => {
        let best = 0;
        let bestDist = Infinity;
        for (let i = 0; i < actualColors; i++) {
          const pOff = i * 3;
          const dr = r8 - palette[pOff];
          const dg = g8 - palette[pOff + 1];
          const db = b8 - palette[pOff + 2];
          // Perceptually weighted squared distance
          const dist = dr * dr * 2 + dg * dg * 4 + db * db;
          if (dist < bestDist) {
            bestDist = dist;
            best = i;
            if (dist === 0) break;
          }
        }
        lut[key] = best;
        return best;
      };

      // 5. Map pixels to palette indices
      const indexed = new Uint8Array(pixelCount);
      if (useDither && actualColors > 2) {
        const strength = actualColors <= 64 ? 2.5 : 1.5;
        let p = 0;
        let idx = 0;
        for (let y = 0; y < height; y++) {
          const rowOff = (y & 3) << 2;
          for (let x = 0; x < width; x++) {
            const d = (BAYER_4X4[rowOff + (x & 3)] * strength) | 0;
            let r = rgba[p] + d;
            let g = rgba[p + 1] + d;
            let b = rgba[p + 2] + d;
            if (r < 0) r = 0; else if (r > 255) r = 255;
            if (g < 0) g = 0; else if (g > 255) g = 255;
            if (b < 0) b = 0; else if (b > 255) b = 255;

            const key = ((r >>> 3) << 10) | ((g >>> 3) << 5) | (b >>> 3);
            let colorIdx = lut[key];
            if (colorIdx === -1) {
              colorIdx = findNearest(key, r, g, b);
            }
            indexed[idx++] = colorIdx;
            p += 4;
          }
        }
      } else {
        for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
          const r = rgba[p];
          const g = rgba[p + 1];
          const b = rgba[p + 2];
          const key = ((r >>> 3) << 10) | ((g >>> 3) << 5) | (b >>> 3);
          let colorIdx = lut[key];
          if (colorIdx === -1) {
            colorIdx = findNearest(key, r, g, b);
          }
          indexed[i] = colorIdx;
        }
      }

      return { palette, bitsPerPixel, indexed };
    }
  }

  /**
   * Spec-compliant GIF89a LZW encoder writing directly into a ByteBuffer.
   */
  class GifLzwEncoder {
    constructor() {
      this.keys = new Int32Array(LZW_HASH_SIZE);
      this.vals = new Uint16Array(LZW_HASH_SIZE);
      this.block = new Uint8Array(256);
    }

    encode(out, indexedPixels, minCodeSize) {
      const clearCode = 1 << minCodeSize;
      const eoiCode = clearCode + 1;
      let codeSize = minCodeSize + 1;
      let nextCode = eoiCode + 1;

      const keys = this.keys;
      const vals = this.vals;
      const block = this.block;
      keys.fill(-1);

      let bitBuf = 0;
      let bitCount = 0;
      let blockLen = 0;

      const flushBlock = () => {
        if (blockLen > 0) {
          out.writeByte(blockLen);
          out.writeBytes(block.subarray(0, blockLen));
          blockLen = 0;
        }
      };

      const writeCode = (code, size) => {
        bitBuf |= code << bitCount;
        bitCount += size;
        while (bitCount >= 8) {
          block[blockLen++] = bitBuf & 0xff;
          bitBuf >>>= 8;
          bitCount -= 8;
          if (blockLen === 255) flushBlock();
        }
      };

      // Write LZW minimum code size byte
      out.writeByte(minCodeSize);
      writeCode(clearCode, codeSize);

      if (indexedPixels.length === 0) {
        writeCode(eoiCode, codeSize);
        if (bitCount > 0) {
          block[blockLen++] = bitBuf & 0xff;
        }
        flushBlock();
        out.writeByte(0x00);
        return;
      }

      let prefix = indexedPixels[0];

      for (let i = 1; i < indexedPixels.length; i++) {
        const k = indexedPixels[i];
        const key = (prefix << 8) | k;
        let slot = ((prefix << 4) ^ k) % LZW_HASH_SIZE;
        if (slot < 0) slot += LZW_HASH_SIZE;

        let found = -1;
        while (keys[slot] !== -1) {
          if (keys[slot] === key) {
            found = vals[slot];
            break;
          }
          slot++;
          if (slot === LZW_HASH_SIZE) slot = 0;
        }

        if (found !== -1) {
          prefix = found;
        } else {
          writeCode(prefix, codeSize);

          if (nextCode < 4096) {
            keys[slot] = key;
            vals[slot] = nextCode;
            if (nextCode === (1 << codeSize) && codeSize < 12) {
              codeSize++;
            }
            nextCode++;
          } else {
            writeCode(clearCode, codeSize);
            keys.fill(-1);
            codeSize = minCodeSize + 1;
            nextCode = eoiCode + 1;
          }
          prefix = k;
        }
      }

      writeCode(prefix, codeSize);
      writeCode(eoiCode, codeSize);

      if (bitCount > 0) {
        block[blockLen++] = bitBuf & 0xff;
      }
      flushBlock();
      out.writeByte(0x00); // Block terminator
    }
  }

  /**
   * Multi-frame animated GIF89a encoder.
   */
  class GifEncoder {
    constructor(width, height, options = {}) {
      this.width = width;
      this.height = height;
      this.maxColors = options.maxColors || 256;
      this.dither = options.dither !== false;
      this.loopCount = options.loopCount !== undefined ? options.loopCount : 0; // 0 = infinite
      this.out = new ByteBuffer(Math.max(65536, width * height * 2));
      this.quantizer = new FrameQuantizer();
      this.lzw = new GifLzwEncoder();
      this.headerWritten = false;
      this.finished = false;
    }

    writeHeader() {
      const out = this.out;
      // GIF89a signature
      out.writeAscii('GIF89a');
      // Logical Screen Descriptor
      out.writeUint16LE(this.width);
      out.writeUint16LE(this.height);
      out.writeByte(0x70); // No Global Color Table, 8-bit color resolution
      out.writeByte(0x00); // Background color index
      out.writeByte(0x00); // Pixel aspect ratio

      // NETSCAPE2.0 Application Extension (Looping)
      out.writeByte(0x21);
      out.writeByte(0xff);
      out.writeByte(0x0b);
      out.writeAscii('NETSCAPE2.0');
      out.writeByte(0x03);
      out.writeByte(0x01);
      out.writeUint16LE(this.loopCount);
      out.writeByte(0x00);

      this.headerWritten = true;
    }

    addFrame(rgba, delayMs = 67) {
      if (this.finished) throw new Error('GifEncoder already finished');
      if (!this.headerWritten) this.writeHeader();

      const { palette, bitsPerPixel, indexed } = this.quantizer.quantize(
        rgba,
        this.width,
        this.height,
        this.maxColors,
        this.dither
      );

      const out = this.out;
      // Graphic Control Extension
      // Note: browsers clamp GIF delays < 20ms (delay < 2) to 100ms
      const delayCs = Math.max(2, Math.round(delayMs / 10));
      out.writeByte(0x21); // Extension introducer
      out.writeByte(0xf9); // Graphic Control Label
      out.writeByte(0x04); // Block size
      out.writeByte(0x04); // Disposal method = 1 (do not dispose), no transparency
      out.writeUint16LE(delayCs);
      out.writeByte(0x00); // Transparent color index (unused)
      out.writeByte(0x00); // Block terminator

      // Image Descriptor
      out.writeByte(0x2c);
      out.writeUint16LE(0); // Left
      out.writeUint16LE(0); // Top
      out.writeUint16LE(this.width);
      out.writeUint16LE(this.height);
      // Local Color Table flag (0x80) | size of LCT (bitsPerPixel - 1)
      out.writeByte(0x80 | ((bitsPerPixel - 1) & 0x07));

      // Local Color Table
      out.writeBytes(palette);

      // Image Data (LZW)
      const minCodeSize = Math.max(2, bitsPerPixel);
      this.lzw.encode(out, indexed, minCodeSize);
    }

    finish() {
      if (!this.headerWritten) this.writeHeader();
      if (!this.finished) {
        this.out.writeByte(0x3b); // GIF Trailer
        this.finished = true;
      }
      return this.out.toUint8Array();
    }
  }

  // ============================================================================
  // 3. X (Twitter) Media Cache & Payload Parser
  // ============================================================================

  const MAX_CACHE_ENTRIES = 2000;
  /** @type {Map<string, { tweetId: string, screenName: string, quotedTweetId: string | null, items: Array<object> }>} */
  const tweetMediaCache = new Map();

  function parseResolutionFromUrl(url) {
    if (!url) return null;
    const match = url.match(/\/(\d{2,4})x(\d{2,4})\//);
    if (!match) return null;
    return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
  }

  function formatBitrate(bitrate) {
    if (!bitrate || bitrate <= 0) return '';
    if (bitrate >= 1000000) return `${(bitrate / 1000000).toFixed(2)} Mbps`;
    return `${Math.round(bitrate / 1000)} kbps`;
  }

  function formatDuration(ms) {
    if (!ms || ms <= 0) return '';
    const totalSec = Math.round(ms / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    return `${min}:${sec < 10 ? '0' : ''}${sec}`;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function normalizeMediaArray(rawMediaList) {
    if (!Array.isArray(rawMediaList)) return [];
    const items = [];
    for (let i = 0; i < rawMediaList.length; i++) {
      const m = rawMediaList[i];
      if (!m || (m.type !== 'video' && m.type !== 'animated_gif')) continue;
      const rawVariants = m.video_info && Array.isArray(m.video_info.variants)
        ? m.video_info.variants
        : [];
      const mp4Variants = rawVariants
        .filter((v) => v && v.url && (!v.content_type || v.content_type.includes('mp4')))
        .map((v) => {
          const res = parseResolutionFromUrl(v.url);
          return {
            url: v.url,
            bitrate: typeof v.bitrate === 'number' ? v.bitrate : 0,
            width: res ? res.width : (m.original_info?.width || 0),
            height: res ? res.height : (m.original_info?.height || 0),
            label: res ? `${res.width}×${res.height}` : (m.type === 'animated_gif' ? '原画质 MP4' : 'MP4'),
          };
        })
        .sort((a, b) => (b.bitrate - a.bitrate) || (b.width * b.height - a.width * a.height));

      // Deduplicate identical URLs
      const seenUrl = new Set();
      const variants = [];
      for (const v of mp4Variants) {
        if (!seenUrl.has(v.url)) {
          seenUrl.add(v.url);
          variants.push(v);
        }
      }

      if (variants.length === 0) continue;

      items.push({
        index: items.length,
        mediaKey: m.media_key || m.id_str || `m_${i}`,
        type: m.type, // 'animated_gif' | 'video'
        poster: m.media_url_https || m.media_url || '',
        durationMs: m.video_info?.duration_millis || 0,
        variants,
      });
    }
    return items;
  }

  function cacheTweetRecord(record) {
    if (!record || !record.tweetId) return;
    const existing = tweetMediaCache.get(record.tweetId);
    if (existing) {
      // Merge richer info
      const mergedItems = record.items.length > 0 ? record.items : existing.items;
      const mergedScreenName = (record.screenName && record.screenName !== 'x_user')
        ? record.screenName
        : existing.screenName;
      const mergedQuoted = record.quotedTweetId || existing.quotedTweetId || null;
      tweetMediaCache.set(record.tweetId, {
        tweetId: record.tweetId,
        screenName: mergedScreenName,
        quotedTweetId: mergedQuoted,
        items: mergedItems,
      });
      return;
    }

    if (tweetMediaCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = tweetMediaCache.keys().next().value;
      if (oldestKey !== undefined) tweetMediaCache.delete(oldestKey);
    }
    tweetMediaCache.set(record.tweetId, record);
  }

  function extractScreenName(tweetObj) {
    const userRes = tweetObj?.core?.user_results?.result;
    return (
      userRes?.core?.screen_name ||
      userRes?.legacy?.screen_name ||
      tweetObj?.user?.screen_name ||
      tweetObj?.author?.screen_name ||
      'x_user'
    );
  }

  /**
   * Deeply traverses X GraphQL / REST / Syndication / FxTwitter JSON payloads
   * and caches all tweets with video / animated_gif media (plus quote links).
   * Returns count of tweets discovered with media.
   */
  function extractMediaFromPayload(payload) {
    if (!payload || typeof payload !== 'object') return 0;

    let foundCount = 0;

    // Special case: FxTwitter API response
    if (payload.tweet && payload.tweet.id && payload.tweet.media) {
      const t = payload.tweet;
      const videos = Array.isArray(t.media.videos) ? t.media.videos : [];
      const items = videos
        .filter((v) => v && v.url)
        .map((v, idx) => {
          const isGif = v.type === 'gif' || v.url.includes('tweet_video');
          const rawVars = Array.isArray(v.variants) && v.variants.length > 0
            ? v.variants.filter((x) => x.url && (!x.content_type || x.content_type.includes('mp4')))
            : [{ url: v.url, bitrate: 0 }];
          const variants = rawVars
            .map((x) => {
              const res = parseResolutionFromUrl(x.url);
              const w = res ? res.width : (v.width || 0);
              const h = res ? res.height : (v.height || 0);
              return {
                url: x.url,
                bitrate: x.bitrate || 0,
                width: w,
                height: h,
                label: w && h ? `${w}×${h}` : (isGif ? '原画质 MP4' : 'MP4'),
              };
            })
            .sort((a, b) => (b.bitrate - a.bitrate) || (b.width * b.height - a.width * a.height));

          return {
            index: idx,
            mediaKey: `fx_${idx}`,
            type: isGif ? 'animated_gif' : 'video',
            poster: v.thumbnail_url || '',
            durationMs: v.duration ? Math.round(v.duration * 1000) : 0,
            variants,
          };
        });

      const quotedId = t.quote?.id ? String(t.quote.id) : null;
      if (items.length > 0 || quotedId) {
        cacheTweetRecord({
          tweetId: String(t.id),
          screenName: t.author?.screen_name || 'x_user',
          quotedTweetId: quotedId,
          items,
        });
        if (items.length > 0) foundCount++;
      }
      if (t.quote) {
        foundCount += extractMediaFromPayload({ tweet: t.quote });
      }
      return foundCount;
    }

    // Special case: Syndication API response
    if (payload.id_str && Array.isArray(payload.mediaDetails)) {
      const items = normalizeMediaArray(payload.mediaDetails);
      const quotedId = payload.quoted_tweet?.id_str || null;
      if (items.length > 0 || quotedId) {
        cacheTweetRecord({
          tweetId: String(payload.id_str),
          screenName: payload.user?.screen_name || 'x_user',
          quotedTweetId: quotedId,
          items,
        });
        if (items.length > 0) foundCount++;
      }
      if (payload.quoted_tweet) {
        foundCount += extractMediaFromPayload(payload.quoted_tweet);
      }
      return foundCount;
    }

    // Generic recursive walk for X GraphQL & REST payloads
    const visited = new WeakSet();
    const skippedLegacy = new WeakSet();
    const stack = [payload];

    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (visited.has(node)) continue;
      visited.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
        }
        continue;
      }

      // Check if current object looks like a GraphQL Tweet node
      if (node.legacy && typeof node.legacy === 'object') {
        const legacy = node.legacy;
        const tweetId = node.rest_id || legacy.id_str;
        if (tweetId && /^\d+$/.test(String(tweetId))) {
          skippedLegacy.add(legacy);
          const mediaList =
            legacy.extended_entities?.media ||
            legacy.entities?.media ||
            [];
          const items = normalizeMediaArray(mediaList);
          const quotedNode = node.quoted_status_result?.result;
          const unwrappedQuoted = quotedNode?.tweet || quotedNode;
          const quotedTweetId =
            unwrappedQuoted?.rest_id ||
            legacy.quoted_status_id_str ||
            null;

          if (items.length > 0 || quotedTweetId) {
            cacheTweetRecord({
              tweetId: String(tweetId),
              screenName: extractScreenName(node),
              quotedTweetId: quotedTweetId ? String(quotedTweetId) : null,
              items,
            });
            if (items.length > 0) foundCount++;
          }
        }
      }

      // Also check legacy v1.1 tweet shape (direct extended_entities + id_str, not already handled as GraphQL legacy)
      if (!node.legacy && !skippedLegacy.has(node) && node.id_str && node.extended_entities?.media) {
        const items = normalizeMediaArray(node.extended_entities.media);
        if (items.length > 0) {
          cacheTweetRecord({
            tweetId: String(node.id_str),
            screenName: node.user?.screen_name || 'x_user',
            quotedTweetId: node.quoted_status_id_str ? String(node.quoted_status_id_str) : null,
            items,
          });
          foundCount++;
        }
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const val = node[keys[i]];
        if (val && typeof val === 'object') {
          stack.push(val);
        }
      }
    }

    return foundCount;
  }

  function calcSyndicationToken(tweetId) {
    return ((Number(tweetId) / 1e15) * Math.PI)
      .toString(36)
      .replace(/(0+|\.)/g, '');
  }

  // ============================================================================
  // 4. Network Interception (XHR + fetch on unsafeWindow at document-start)
  // ============================================================================

  let onMediaDiscoveredCallback = null;

  function shouldInspectUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /\/i\/api\/|\/graphql\/|TweetDetail|TweetResult|Timeline|Bookmarks|Likes|UserMedia|UserTweets|Search/i.test(url);
  }

  function processApiTextAsync(text) {
    if (!text || text.length < 20) return;
    const trimmed = text.trimStart();
    if (trimmed[0] !== '{' && trimmed[0] !== '[') return;
    if (!trimmed.includes('video_info') && !trimmed.includes('animated_gif') && !trimmed.includes('quoted_status')) {
      return;
    }
    setTimeout(() => {
      try {
        const json = JSON.parse(text);
        const found = extractMediaFromPayload(json);
        if (found > 0 && typeof onMediaDiscoveredCallback === 'function') {
          onMediaDiscoveredCallback();
        }
      } catch (_) {
        // Ignore malformed JSON
      }
    }, 0);
  }

  function installNetworkHooks() {
    const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    if (!pageWin || pageWin.__XMD_HOOKED__) return;
    pageWin.__XMD_HOOKED__ = true;

    // 1. Hook fetch
    const origFetch = pageWin.fetch;
    if (typeof origFetch === 'function') {
      const hookedFetch = function (...args) {
        const req = args[0];
        const url = typeof req === 'string' ? req : (req && req.url ? req.url : '');
        const promise = origFetch.apply(this, args);
        if (shouldInspectUrl(url)) {
          promise.then((response) => {
            try {
              if (response && response.ok) {
                const clone = response.clone();
                clone.text().then(processApiTextAsync).catch(() => {});
              }
            } catch (_) {
              // ignore clone errors
            }
          }).catch(() => {});
        }
        return promise;
      };

      try {
        if (typeof exportFunction === 'function') {
          pageWin.fetch = exportFunction(hookedFetch, pageWin);
        } else {
          pageWin.fetch = hookedFetch;
        }
      } catch (_) {
        // Fallback if read-only
      }
    }

    // 2. Hook XMLHttpRequest
    const XHR = pageWin.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const origOpen = XHR.prototype.open;
      const origSend = XHR.prototype.send;

      const hookedOpen = function (method, url, ...rest) {
        try {
          this.__xmdUrl = typeof url === 'string' ? url : String(url || '');
        } catch (_) {}
        return origOpen.call(this, method, url, ...rest);
      };

      const hookedSend = function (...args) {
        try {
          if (shouldInspectUrl(this.__xmdUrl)) {
            this.addEventListener('load', function () {
              try {
                if (this.status >= 200 && this.status < 300) {
                  if (!this.responseType || this.responseType === 'text') {
                    processApiTextAsync(this.responseText);
                  } else if (this.responseType === 'json' && this.response) {
                    const found = extractMediaFromPayload(this.response);
                    if (found > 0 && typeof onMediaDiscoveredCallback === 'function') {
                      onMediaDiscoveredCallback();
                    }
                  }
                }
              } catch (_) {}
            });
          }
        } catch (_) {}
        return origSend.apply(this, args);
      };

      try {
        if (typeof exportFunction === 'function') {
          XHR.prototype.open = exportFunction(hookedOpen, pageWin);
          XHR.prototype.send = exportFunction(hookedSend, pageWin);
        } else {
          XHR.prototype.open = hookedOpen;
          XHR.prototype.send = hookedSend;
        }
      } catch (_) {}
    }
  }

  // Install hooks immediately at document-start in browser environments
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    installNetworkHooks();
  }

  // ============================================================================
  // 5. Fallback Media Resolution (DOM + Syndication API + FxTwitter API)
  // ============================================================================

  function gmFetchJson(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('GM_xmlhttpRequest unavailable'));
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType: 'text',
        timeout: 15000,
        onload(res) {
          if (res.status >= 200 && res.status < 300) {
            try {
              resolve(JSON.parse(res.responseText));
            } catch (err) {
              reject(err);
            }
          } else {
            reject(new Error(`HTTP ${res.status}`));
          }
        },
        onerror() {
          reject(new Error('Network error'));
        },
        ontimeout() {
          reject(new Error('Request timeout'));
        },
      });
    });
  }

  function gmFetchBlob(url, onProgress, abortSignal) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('GM_xmlhttpRequest unavailable'));
        return;
      }
      if (abortSignal?.aborted) {
        reject(new Error('已取消'));
        return;
      }

      const req = GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType: 'blob',
        onprogress(ev) {
          if (onProgress && ev.lengthComputable && ev.total > 0) {
            onProgress(ev.loaded, ev.total);
          }
        },
        onload(res) {
          if (res.status >= 200 && res.status < 300 && res.response) {
            resolve(res.response);
          } else {
            reject(new Error(`下载失败 (HTTP ${res.status})`));
          }
        },
        onerror() {
          reject(new Error('网络错误，无法下载媒体文件'));
        },
        onabort() {
          reject(new Error('已取消'));
        },
      });

      if (abortSignal) {
        abortSignal.addEventListener('abort', () => {
          try {
            req.abort();
          } catch (_) {}
        }, { once: true });
      }
    });
  }

  function extractDomMediaFallback(article, tweetId) {
    if (!article) return null;
    const videos = Array.from(article.querySelectorAll('video'));
    const items = [];
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      let src = v.currentSrc || v.src || '';
      if (!src) {
        const sourceEl = v.querySelector('source[src]');
        if (sourceEl) src = sourceEl.getAttribute('src') || '';
      }
      if (src && /^https?:\/\/video\.twimg\.com\//.test(src)) {
        const isGif = src.includes('tweet_video');
        const res = parseResolutionFromUrl(src);
        items.push({
          index: items.length,
          mediaKey: `dom_${i}`,
          type: isGif ? 'animated_gif' : 'video',
          poster: v.poster || '',
          durationMs: Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration * 1000) : 0,
          variants: [
            {
              url: src,
              bitrate: 0,
              width: res ? res.width : (v.videoWidth || 0),
              height: res ? res.height : (v.videoHeight || 0),
              label: res ? `${res.width}×${res.height}` : (isGif ? '原画质 MP4' : 'MP4'),
            },
          ],
        });
      }
    }
    if (items.length === 0) return null;
    const screenName = extractScreenNameFromArticle(article);
    return {
      tweetId: tweetId || String(Date.now()),
      screenName,
      quotedTweetId: null,
      items,
    };
  }

  async function resolveTweetMedia(tweetId, article) {
    // 1. Check in-memory cache first
    const cached = tweetId ? tweetMediaCache.get(tweetId) : null;
    if (cached && cached.items.length > 0) {
      return cached;
    }

    // 2. If main tweet has no media, check cached quoted tweet
    if (cached && cached.quotedTweetId) {
      const qCached = tweetMediaCache.get(cached.quotedTweetId);
      if (qCached && qCached.items.length > 0) {
        return qCached;
      }
    }

    // 3. Direct DOM <video src="https://video.twimg.com/..."> (instant for animated_gif!)
    const domFallback = extractDomMediaFallback(article, tweetId);
    if (domFallback && domFallback.items.length > 0) {
      return domFallback;
    }

    if (!tweetId) return null;

    // 4. Fallback: X Syndication API
    try {
      const token = calcSyndicationToken(tweetId);
      const syndUrl = `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(tweetId)}&lang=en&token=${encodeURIComponent(token)}`;
      const syndData = await gmFetchJson(syndUrl);
      extractMediaFromPayload(syndData);
      const afterSynd = tweetMediaCache.get(tweetId);
      if (afterSynd && afterSynd.items.length > 0) return afterSynd;
      if (afterSynd && afterSynd.quotedTweetId) {
        const qAfterSynd = tweetMediaCache.get(afterSynd.quotedTweetId);
        if (qAfterSynd && qAfterSynd.items.length > 0) return qAfterSynd;
      }
    } catch (_) {
      // Proceed to next fallback
    }

    // 5. Fallback: FxTwitter public API
    try {
      const fxUrl = `https://api.fxtwitter.com/status/${encodeURIComponent(tweetId)}`;
      const fxData = await gmFetchJson(fxUrl);
      extractMediaFromPayload(fxData);
      const afterFx = tweetMediaCache.get(tweetId);
      if (afterFx && afterFx.items.length > 0) return afterFx;
      if (afterFx && afterFx.quotedTweetId) {
        const qAfterFx = tweetMediaCache.get(afterFx.quotedTweetId);
        if (qAfterFx && qAfterFx.items.length > 0) return qAfterFx;
      }
    } catch (_) {
      // All fallbacks failed
    }

    return null;
  }

  // ============================================================================
  // 6. MP4-to-GIF Browser Conversion Pipeline
  // ============================================================================

  function waitForVideoEvent(video, eventName, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`视频事件超时: ${eventName}`));
        }
      }, timeoutMs);

      const onEvent = () => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve();
        }
      };

      const onError = () => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error('视频解码失败'));
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener(eventName, onEvent);
        video.removeEventListener('error', onError);
      };

      video.addEventListener(eventName, onEvent, { once: true });
      video.addEventListener('error', onError, { once: true });
    });
  }

  async function convertMp4BlobToGif(mp4Blob, options, onProgress, abortSignal) {
    const fps = options.gifFps || 15;
    const maxWidth = options.gifMaxWidth || 0;
    const dither = options.gifDither !== false;
    const maxColors = options.gifMaxColors || 256;

    const blobUrl = URL.createObjectURL(mp4Blob);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
    document.body.appendChild(video);

    try {
      const loadedPromise = waitForVideoEvent(video, 'loadeddata', 15000);
      video.src = blobUrl;
      video.load();
      await loadedPromise;

      if (abortSignal?.aborted) throw new Error('已取消');

      const srcW = video.videoWidth;
      const srcH = video.videoHeight;
      const duration = video.duration;

      if (!srcW || !srcH || !Number.isFinite(duration) || duration <= 0) {
        throw new Error('无法读取视频尺寸或时长');
      }

      let outW = srcW;
      let outH = srcH;
      if (maxWidth > 0 && srcW > maxWidth) {
        outW = maxWidth;
        outH = Math.max(2, Math.round((srcH * maxWidth) / srcW));
      }

      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });

      const frameDelayMs = Math.round(1000 / fps);
      const maxFrames = 450; // Safety limit (~30s at 15fps)
      const rawFrames = Math.max(1, Math.round(duration * fps));
      const totalFrames = Math.min(rawFrames, maxFrames);
      const effectiveDuration = rawFrames > maxFrames ? (maxFrames / fps) : duration;

      const encoder = new GifEncoder(outW, outH, {
        maxColors,
        dither,
        loopCount: 0,
      });

      for (let i = 0; i < totalFrames; i++) {
        if (abortSignal?.aborted) throw new Error('已取消');

        const targetTime = totalFrames === 1
          ? 0
          : Math.min(effectiveDuration - 0.005, (i * effectiveDuration) / totalFrames);

        if (Math.abs(video.currentTime - targetTime) > 0.002) {
          const seekPromise = waitForVideoEvent(video, 'seeked', 5000);
          video.currentTime = Math.max(0, targetTime);
          try {
            await seekPromise;
          } catch (_) {
            // If final frame seek times out slightly, draw current frame gracefully
          }
        }

        if (abortSignal?.aborted) throw new Error('已取消');

        ctx.drawImage(video, 0, 0, outW, outH);
        const imageData = ctx.getImageData(0, 0, outW, outH);
        encoder.addFrame(imageData.data, frameDelayMs);

        if (onProgress) onProgress(i + 1, totalFrames);

        // Yield to keep page & progress bar responsive
        await new Promise((r) => setTimeout(r, 0));
      }

      const gifBytes = encoder.finish();
      return new Blob([gifBytes], { type: 'image/gif' });
    } finally {
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
      URL.revokeObjectURL(blobUrl);
    }
  }

  // ============================================================================
  // 7. File Download Helper
  // ============================================================================

  function sanitizeFilename(name) {
    return String(name || 'x_media')
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 120);
  }

  function buildFilename(record, item, variant, ext) {
    const user = sanitizeFilename(record.screenName || 'x_user');
    const id = sanitizeFilename(record.tweetId || Date.now());
    const idxPart = record.items.length > 1 ? `_${item.index + 1}` : '';
    const resPart = ext === 'mp4' && variant?.width && variant?.height
      ? `_${variant.width}x${variant.height}`
      : '';
    return `x_${user}_${id}${idxPart}${resPart}.${ext}`;
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  // ============================================================================
  // 8. UI Styling, Theme Detection, Toast Progress & Floating Popover
  // ============================================================================

  const STYLES = `
    .xmd-btn-wrap {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
    }

    .xmd-action-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 34.75px;
      height: 34.75px;
      border-radius: 9999px;
      border: none;
      background: transparent;
      color: rgb(113, 118, 123);
      cursor: pointer;
      padding: 0;
      margin: 0;
      transition: background-color 0.18s ease, color 0.18s ease;
      position: relative;
    }

    .xmd-action-btn:hover {
      background-color: rgba(29, 155, 240, 0.12);
      color: rgb(29, 155, 240);
    }

    .xmd-action-btn svg {
      width: 18.75px;
      height: 18.75px;
      fill: currentColor;
      pointer-events: none;
    }

    .xmd-badge-gif {
      position: absolute;
      top: 1px;
      right: 0;
      font-size: 8px;
      line-height: 1;
      font-weight: 700;
      padding: 1px 3px;
      border-radius: 3px;
      background: rgb(29, 155, 240);
      color: #fff;
      pointer-events: none;
      letter-spacing: 0.2px;
    }

    /* Popover */
    .xmd-popover {
      position: fixed;
      z-index: 2147483640;
      width: 330px;
      max-width: calc(100vw - 24px);
      max-height: calc(100vh - 24px);
      overflow-y: auto;
      border-radius: 16px;
      padding: 14px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 13px;
      line-height: 1.4;
      box-shadow: 0 8px 30px rgba(0, 0, 0, 0.35), 0 0 0 1px var(--xmd-border);
      background: var(--xmd-bg);
      color: var(--xmd-text);
      box-sizing: border-box;
      animation: xmdFadeIn 0.12s ease-out;
    }

    @keyframes xmdFadeIn {
      from { opacity: 0; transform: translateY(-4px) scale(0.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }

    .xmd-theme-dark {
      --xmd-bg: #000000;
      --xmd-surface: #16181c;
      --xmd-surface-hover: #202327;
      --xmd-border: #2f3336;
      --xmd-text: #e7e9ea;
      --xmd-muted: #71767b;
      --xmd-accent: #1d9bf0;
      --xmd-accent-hover: #1a8cd8;
      --xmd-gif: #00ba7c;
      --xmd-gif-hover: #00a26c;
    }

    .xmd-theme-dim {
      --xmd-bg: #15202b;
      --xmd-surface: #1e2732;
      --xmd-surface-hover: #273340;
      --xmd-border: #38444d;
      --xmd-text: #f7f9f9;
      --xmd-muted: #8b98a5;
      --xmd-accent: #1d9bf0;
      --xmd-accent-hover: #1a8cd8;
      --xmd-gif: #00ba7c;
      --xmd-gif-hover: #00a26c;
    }

    .xmd-theme-light {
      --xmd-bg: #ffffff;
      --xmd-surface: #f7f9f9;
      --xmd-surface-hover: #eff3f4;
      --xmd-border: #eff3f4;
      --xmd-text: #0f1419;
      --xmd-muted: #536471;
      --xmd-accent: #1d9bf0;
      --xmd-accent-hover: #1a8cd8;
      --xmd-gif: #00ba7c;
      --xmd-gif-hover: #00a26c;
    }

    .xmd-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 10px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--xmd-border);
    }

    .xmd-title {
      font-weight: 700;
      font-size: 14px;
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .xmd-header-actions {
      display: flex;
      align-items: center;
      gap: 4px;
    }

    .xmd-icon-btn {
      width: 28px;
      height: 28px;
      border-radius: 9999px;
      border: none;
      background: transparent;
      color: var(--xmd-muted);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 14px;
      transition: background 0.15s, color 0.15s;
    }

    .xmd-icon-btn:hover {
      background: var(--xmd-surface-hover);
      color: var(--xmd-text);
    }

    .xmd-media-card {
      background: var(--xmd-surface);
      border: 1px solid var(--xmd-border);
      border-radius: 12px;
      padding: 10px;
      margin-bottom: 10px;
    }

    .xmd-media-card:last-child {
      margin-bottom: 0;
    }

    .xmd-media-top {
      display: flex;
      gap: 10px;
      align-items: center;
      margin-bottom: 10px;
    }

    .xmd-thumb {
      width: 56px;
      height: 56px;
      border-radius: 8px;
      object-fit: cover;
      background: #222;
      flex-shrink: 0;
    }

    .xmd-meta {
      min-width: 0;
      flex: 1;
    }

    .xmd-tag-row {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 4px;
    }

    .xmd-tag {
      display: inline-block;
      font-size: 11px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 4px;
    }

    .xmd-tag-gif {
      background: rgba(0, 186, 124, 0.16);
      color: var(--xmd-gif);
    }

    .xmd-tag-video {
      background: rgba(29, 155, 240, 0.16);
      color: var(--xmd-accent);
    }

    .xmd-submeta {
      font-size: 12px;
      color: var(--xmd-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .xmd-btn-row {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }

    .xmd-btn {
      flex: 1;
      min-width: 110px;
      padding: 7px 10px;
      border-radius: 9999px;
      border: none;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      transition: background 0.15s, opacity 0.15s;
    }

    .xmd-btn-primary {
      background: var(--xmd-accent);
      color: #fff;
    }

    .xmd-btn-primary:hover {
      background: var(--xmd-accent-hover);
    }

    .xmd-btn-gif {
      background: var(--xmd-gif);
      color: #fff;
    }

    .xmd-btn-gif:hover {
      background: var(--xmd-gif-hover);
    }

    .xmd-btn-secondary {
      background: transparent;
      color: var(--xmd-text);
      border: 1px solid var(--xmd-border);
    }

    .xmd-btn-secondary:hover {
      background: var(--xmd-surface-hover);
    }

    .xmd-variants {
      margin-top: 8px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .xmd-variant-btn {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      padding: 6px 10px;
      border-radius: 8px;
      border: 1px solid var(--xmd-border);
      background: transparent;
      color: var(--xmd-text);
      font-size: 12px;
      cursor: pointer;
      text-align: left;
      transition: background 0.15s;
    }

    .xmd-variant-btn:hover {
      background: var(--xmd-surface-hover);
    }

    .xmd-variant-sub {
      color: var(--xmd-muted);
      font-size: 11px;
    }

    /* Settings panel */
    .xmd-settings {
      background: var(--xmd-surface);
      border: 1px solid var(--xmd-border);
      border-radius: 12px;
      padding: 10px;
      margin-bottom: 10px;
    }

    .xmd-setting-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
    }

    .xmd-setting-row:last-child {
      margin-bottom: 0;
    }

    .xmd-select {
      background: var(--xmd-bg);
      color: var(--xmd-text);
      border: 1px solid var(--xmd-border);
      border-radius: 6px;
      padding: 3px 6px;
      font-size: 12px;
      outline: none;
    }

    .xmd-loading, .xmd-empty {
      padding: 18px 8px;
      text-align: center;
      color: var(--xmd-muted);
    }

    /* Toast Stack */
    .xmd-toast-stack {
      position: fixed;
      right: 18px;
      bottom: 18px;
      z-index: 2147483645;
      display: flex;
      flex-direction: column;
      gap: 10px;
      width: 310px;
      max-width: calc(100vw - 36px);
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }

    .xmd-toast {
      pointer-events: auto;
      background: var(--xmd-bg);
      color: var(--xmd-text);
      border: 1px solid var(--xmd-border);
      border-radius: 12px;
      padding: 10px 12px;
      box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
      font-size: 12.5px;
    }

    .xmd-toast-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }

    .xmd-toast-title {
      font-weight: 700;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .xmd-toast-cancel {
      border: none;
      background: transparent;
      color: var(--xmd-muted);
      cursor: pointer;
      font-size: 12px;
      padding: 2px 6px;
      border-radius: 6px;
      flex-shrink: 0;
    }

    .xmd-toast-cancel:hover {
      background: var(--xmd-surface-hover);
      color: #f4212e;
    }

    .xmd-toast-status {
      color: var(--xmd-muted);
      font-size: 11.5px;
      margin-bottom: 6px;
    }

    .xmd-progress-track {
      width: 100%;
      height: 5px;
      border-radius: 9999px;
      background: var(--xmd-surface-hover);
      overflow: hidden;
    }

    .xmd-progress-bar {
      height: 100%;
      width: 0%;
      border-radius: 9999px;
      background: var(--xmd-accent);
      transition: width 0.12s linear;
    }

    .xmd-progress-bar.xmd-bar-gif {
      background: var(--xmd-gif);
    }

    .xmd-progress-bar.xmd-bar-error {
      background: #f4212e;
    }
  `;

  function detectThemeClass() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg.match(/\d+/g);
      if (m && m.length >= 3) {
        const r = Number(m[0]);
        const g = Number(m[1]);
        const b = Number(m[2]);
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (lum > 180) return 'xmd-theme-light';
        if (lum > 15) return 'xmd-theme-dim';
      }
    } catch (_) {}
    return 'xmd-theme-dark';
  }

  let toastContainer = null;

  function ensureToastContainer() {
    if (toastContainer && document.body.contains(toastContainer)) {
      toastContainer.className = `xmd-toast-stack ${detectThemeClass()}`;
      return toastContainer;
    }
    toastContainer = document.createElement('div');
    toastContainer.className = `xmd-toast-stack ${detectThemeClass()}`;
    document.body.appendChild(toastContainer);
    return toastContainer;
  }

  function createTaskToast(title, isGifTask = false) {
    const container = ensureToastContainer();
    const controller = new AbortController();

    const el = document.createElement('div');
    el.className = 'xmd-toast';
    el.innerHTML = `
      <div class="xmd-toast-top">
        <div class="xmd-toast-title"></div>
        <button class="xmd-toast-cancel" type="button">取消</button>
      </div>
      <div class="xmd-toast-status">准备中...</div>
      <div class="xmd-progress-track">
        <div class="xmd-progress-bar ${isGifTask ? 'xmd-bar-gif' : ''}"></div>
      </div>
    `;

    const titleEl = el.querySelector('.xmd-toast-title');
    const statusEl = el.querySelector('.xmd-toast-status');
    const barEl = el.querySelector('.xmd-progress-bar');
    const cancelBtn = el.querySelector('.xmd-toast-cancel');

    titleEl.textContent = title;
    cancelBtn.addEventListener('click', () => {
      controller.abort();
      cancelBtn.disabled = true;
      statusEl.textContent = '正在取消...';
    });

    container.appendChild(el);

    const removeAfter = (ms) => {
      setTimeout(() => {
        el.remove();
      }, ms);
    };

    return {
      signal: controller.signal,
      update(statusText, percent) {
        statusEl.textContent = statusText;
        if (typeof percent === 'number' && Number.isFinite(percent)) {
          barEl.style.width = `${Math.max(0, Math.min(100, percent))}%`;
        }
      },
      done(statusText) {
        cancelBtn.style.display = 'none';
        statusEl.textContent = statusText;
        barEl.style.width = '100%';
        removeAfter(3000);
      },
      fail(errMsg) {
        cancelBtn.style.display = 'none';
        statusEl.textContent = errMsg;
        barEl.classList.add('xmd-bar-error');
        barEl.style.width = '100%';
        removeAfter(4500);
      },
    };
  }

  // ============================================================================
  // 9. Download & Convert Actions
  // ============================================================================

  async function runDownloadMp4(record, item, variant) {
    const filename = buildFilename(record, item, variant, 'mp4');
    const toast = createTaskToast(filename, false);
    try {
      toast.update('正在下载 MP4...', 5);
      const blob = await gmFetchBlob(
        variant.url,
        (loaded, total) => {
          const pct = Math.round((loaded / total) * 100);
          toast.update(`正在下载 MP4... ${pct}% (${formatBytes(loaded)} / ${formatBytes(total)})`, pct);
        },
        toast.signal
      );
      triggerBlobDownload(blob, filename);
      toast.done(`下载完成 (${formatBytes(blob.size)})`);
    } catch (err) {
      toast.fail(err?.message || '下载失败');
    }
  }

  async function runDownloadAsGif(record, item, variant) {
    const filename = buildFilename(record, item, variant, 'gif');
    const toast = createTaskToast(filename, true);
    try {
      toast.update('步骤 1/2: 正在获取源视频...', 5);
      const mp4Blob = await gmFetchBlob(
        variant.url,
        (loaded, total) => {
          const pct = Math.round((loaded / total) * 35);
          toast.update(`步骤 1/2: 正在获取源视频 (${formatBytes(loaded)})...`, pct);
        },
        toast.signal
      );

      toast.update('步骤 2/2: 正在解码并编码 GIF...', 38);
      const gifBlob = await convertMp4BlobToGif(
        mp4Blob,
        settings,
        (doneFrames, totalFrames) => {
          const pct = 38 + Math.round((doneFrames / totalFrames) * 60);
          toast.update(`步骤 2/2: 正在编码 GIF (${doneFrames}/${totalFrames} 帧)...`, pct);
        },
        toast.signal
      );

      triggerBlobDownload(gifBlob, filename);
      toast.done(`GIF 转换完成 (${formatBytes(gifBlob.size)})`);
    } catch (err) {
      toast.fail(err?.message || 'GIF 转换失败');
    }
  }

  // ============================================================================
  // 10. Popover Menu & Settings UI
  // ============================================================================

  let activePopover = null;
  let activePopoverAnchor = null;

  function closePopover() {
    if (activePopover) {
      activePopover.remove();
      activePopover = null;
      activePopoverAnchor = null;
    }
  }

  function positionPopover(popover, anchorEl) {
    const margin = 12;
    const popRect = popover.getBoundingClientRect();

    if (!anchorEl || !document.body.contains(anchorEl)) {
      popover.style.left = `${Math.max(margin, (window.innerWidth - popRect.width) / 2)}px`;
      popover.style.top = `${Math.max(margin, Math.min(window.innerHeight - popRect.height - margin, 80))}px`;
      return;
    }

    const rect = anchorEl.getBoundingClientRect();
    let left = rect.left - popRect.width + rect.width;
    let top = rect.bottom + 8;

    if (left < margin) left = margin;
    if (left + popRect.width > window.innerWidth - margin) {
      left = window.innerWidth - popRect.width - margin;
    }

    if (top + popRect.height > window.innerHeight - margin) {
      const aboveTop = rect.top - popRect.height - 8;
      top = aboveTop >= margin ? aboveTop : Math.max(margin, window.innerHeight - popRect.height - margin);
    }

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  function renderSettingsBlock(container) {
    const box = document.createElement('div');
    box.className = 'xmd-settings';
    box.innerHTML = `
      <div class="xmd-setting-row">
        <span>GIF 帧率 (FPS)</span>
        <select class="xmd-select" data-key="gifFps">
          <option value="10">10 fps (体积小)</option>
          <option value="12">12 fps</option>
          <option value="15">15 fps (推荐)</option>
          <option value="20">20 fps (流畅)</option>
          <option value="24">24 fps (高帧率)</option>
        </select>
      </div>
      <div class="xmd-setting-row">
        <span>GIF 最大宽度</span>
        <select class="xmd-select" data-key="gifMaxWidth">
          <option value="360">360 px (轻量)</option>
          <option value="480">480 px (推荐)</option>
          <option value="640">640 px (清晰)</option>
          <option value="720">720 px (高清)</option>
          <option value="0">原尺寸</option>
        </select>
      </div>
      <div class="xmd-setting-row">
        <span>色彩量化</span>
        <select class="xmd-select" data-key="gifMaxColors">
          <option value="256">256 色 (最佳画质)</option>
          <option value="128">128 色 (均衡)</option>
          <option value="64">64 色 (极简体积)</option>
        </select>
      </div>
      <div class="xmd-setting-row">
        <span>有序抖动 (减少色带)</span>
        <input type="checkbox" data-key="gifDither" />
      </div>
    `;

    const fpsSel = box.querySelector('[data-key="gifFps"]');
    const widthSel = box.querySelector('[data-key="gifMaxWidth"]');
    const colorsSel = box.querySelector('[data-key="gifMaxColors"]');
    const ditherCb = box.querySelector('[data-key="gifDither"]');

    fpsSel.value = String(settings.gifFps);
    widthSel.value = String(settings.gifMaxWidth);
    colorsSel.value = String(settings.gifMaxColors);
    ditherCb.checked = Boolean(settings.gifDither);

    const onChange = () => {
      saveSettings({
        gifFps: Number(fpsSel.value),
        gifMaxWidth: Number(widthSel.value),
        gifMaxColors: Number(colorsSel.value),
        gifDither: ditherCb.checked,
      });
    };

    fpsSel.addEventListener('change', onChange);
    widthSel.addEventListener('change', onChange);
    colorsSel.addEventListener('change', onChange);
    ditherCb.addEventListener('change', onChange);

    container.appendChild(box);
  }

  function openSettingsModal() {
    closePopover();
    const pop = document.createElement('div');
    pop.className = `xmd-popover ${detectThemeClass()}`;
    pop.innerHTML = `
      <div class="xmd-header">
        <div class="xmd-title">GIF 转换参数设置</div>
        <div class="xmd-header-actions">
          <button class="xmd-icon-btn xmd-close-btn" type="button" title="关闭">✕</button>
        </div>
      </div>
      <div class="xmd-body"></div>
    `;
    pop.querySelector('.xmd-close-btn').addEventListener('click', closePopover);
    renderSettingsBlock(pop.querySelector('.xmd-body'));
    document.body.appendChild(pop);
    activePopover = pop;
    positionPopover(pop, null);
  }

  async function openMediaPopover(anchorBtn, tweetId, article) {
    if (activePopover && activePopoverAnchor === anchorBtn) {
      closePopover();
      return;
    }
    closePopover();

    const pop = document.createElement('div');
    pop.className = `xmd-popover ${detectThemeClass()}`;
    pop.innerHTML = `
      <div class="xmd-header">
        <div class="xmd-title">媒体下载</div>
        <div class="xmd-header-actions">
          <button class="xmd-icon-btn xmd-toggle-settings" type="button" title="GIF 转换设置">⚙</button>
          <button class="xmd-icon-btn xmd-close-btn" type="button" title="关闭">✕</button>
        </div>
      </div>
      <div class="xmd-settings-slot" style="display:none;"></div>
      <div class="xmd-body"><div class="xmd-loading">正在解析媒体链接...</div></div>
    `;

    const settingsSlot = pop.querySelector('.xmd-settings-slot');
    const bodyEl = pop.querySelector('.xmd-body');
    let settingsOpen = false;

    pop.querySelector('.xmd-close-btn').addEventListener('click', closePopover);
    pop.querySelector('.xmd-toggle-settings').addEventListener('click', () => {
      settingsOpen = !settingsOpen;
      settingsSlot.style.display = settingsOpen ? 'block' : 'none';
      if (settingsOpen && settingsSlot.childElementCount === 0) {
        renderSettingsBlock(settingsSlot);
      }
      positionPopover(pop, anchorBtn);
    });

    document.body.appendChild(pop);
    activePopover = pop;
    activePopoverAnchor = anchorBtn;
    positionPopover(pop, anchorBtn);

    const record = await resolveTweetMedia(tweetId, article);
    if (activePopover !== pop) return; // closed while loading

    bodyEl.innerHTML = '';
    if (!record || !record.items || record.items.length === 0) {
      bodyEl.innerHTML = '<div class="xmd-empty">未获取到该推文的视频或动态图资源。<br>请刷新页面或点开推文详情后再试。</div>';
      positionPopover(pop, anchorBtn);
      return;
    }

    const titleEl = pop.querySelector('.xmd-title');
    titleEl.textContent = record.items.length > 1
      ? `媒体下载 (${record.items.length} 项)`
      : (record.items[0].type === 'animated_gif' ? '动态图下载' : '视频下载');

    for (const item of record.items) {
      const card = document.createElement('div');
      card.className = 'xmd-media-card';

      const isGif = item.type === 'animated_gif';
      const bestVariant = item.variants[0];
      const durText = formatDuration(item.durationMs);
      const resText = bestVariant?.width && bestVariant?.height
        ? `${bestVariant.width}×${bestVariant.height}`
        : '';
      const subParts = [`@${record.screenName}`];
      if (resText) subParts.push(resText);
      if (durText) subParts.push(durText);

      const topHtml = `
        <div class="xmd-media-top">
          ${item.poster ? `<img class="xmd-thumb" src="${item.poster}" alt="" />` : ''}
          <div class="xmd-meta">
            <div class="xmd-tag-row">
              <span class="xmd-tag ${isGif ? 'xmd-tag-gif' : 'xmd-tag-video'}">${isGif ? 'GIF 动态图' : '视频'}</span>
              ${record.items.length > 1 ? `<span class="xmd-submeta">#${item.index + 1}</span>` : ''}
            </div>
            <div class="xmd-submeta">${subParts.join(' · ')}</div>
          </div>
        </div>
      `;
      card.innerHTML = topHtml;

      const btnRow = document.createElement('div');
      btnRow.className = 'xmd-btn-row';

      if (isGif) {
        const gifBtn = document.createElement('button');
        gifBtn.type = 'button';
        gifBtn.className = 'xmd-btn xmd-btn-gif';
        gifBtn.textContent = `转为 GIF (${settings.gifFps}fps)`;
        gifBtn.addEventListener('click', () => {
          closePopover();
          runDownloadAsGif(record, item, bestVariant);
        });

        const mp4Btn = document.createElement('button');
        mp4Btn.type = 'button';
        mp4Btn.className = 'xmd-btn xmd-btn-secondary';
        mp4Btn.textContent = '下载原版 MP4';
        mp4Btn.addEventListener('click', () => {
          closePopover();
          runDownloadMp4(record, item, bestVariant);
        });

        btnRow.appendChild(gifBtn);
        btnRow.appendChild(mp4Btn);
      } else {
        const bestBtn = document.createElement('button');
        bestBtn.type = 'button';
        bestBtn.className = 'xmd-btn xmd-btn-primary';
        bestBtn.textContent = `下载最高画质${resText ? ` (${resText})` : ''}`;
        bestBtn.addEventListener('click', () => {
          closePopover();
          runDownloadMp4(record, item, bestVariant);
        });

        const toGifBtn = document.createElement('button');
        toGifBtn.type = 'button';
        toGifBtn.className = 'xmd-btn xmd-btn-secondary';
        toGifBtn.textContent = '转为 GIF';
        toGifBtn.title = item.durationMs > 20000
          ? '视频较长，转换将自动截取前约 30 秒'
          : '将此视频转换为 GIF 动图';
        toGifBtn.addEventListener('click', () => {
          closePopover();
          // Use a moderate resolution variant for faster GIF conversion if available
          const gifSrcVariant = item.variants.find((v) => v.width && v.width <= 720) || bestVariant;
          runDownloadAsGif(record, item, gifSrcVariant);
        });

        btnRow.appendChild(bestBtn);
        btnRow.appendChild(toGifBtn);
      }

      card.appendChild(btnRow);

      // Show additional resolution choices for videos with multiple variants
      if (!isGif && item.variants.length > 1) {
        const variantsBox = document.createElement('div');
        variantsBox.className = 'xmd-variants';

        for (const v of item.variants) {
          const vBtn = document.createElement('button');
          vBtn.type = 'button';
          vBtn.className = 'xmd-variant-btn';
          const br = formatBitrate(v.bitrate);
          vBtn.innerHTML = `
            <span>MP4 · ${v.label}</span>
            <span class="xmd-variant-sub">${br || '下载'}</span>
          `;
          vBtn.addEventListener('click', () => {
            closePopover();
            runDownloadMp4(record, item, v);
          });
          variantsBox.appendChild(vBtn);
        }

        card.appendChild(variantsBox);
      }

      bodyEl.appendChild(card);
    }

    positionPopover(pop, anchorBtn);
  }

  // ============================================================================
  // 11. DOM Scanning & Native-Style Button Injection
  // ============================================================================

  const DOWNLOAD_ICON_SVG = `
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 15.586l4.293-4.293 1.414 1.414L12 18.414l-5.707-5.707 1.414-1.414L12 15.586zM11 3h2v13h-2V3zm-7 16h16v2H4v-2z"></path>
    </svg>
  `;

  function extractTweetIdFromArticle(article) {
    // 1. Primary tweet permalink wraps a <time> element (first one in DOM order is the main tweet)
    const timeEls = article.querySelectorAll('time');
    for (let i = 0; i < timeEls.length; i++) {
      const link = timeEls[i].closest('a[href*="/status/"]');
      if (link) {
        const m = link.getAttribute('href').match(/\/status\/(\d+)/);
        if (m) return m[1];
      }
    }

    // 2. Any /status/ link inside the article
    const links = article.querySelectorAll('a[href*="/status/"]');
    for (let i = 0; i < links.length; i++) {
      const href = links[i].getAttribute('href') || '';
      // Skip analytics/photo sub-links if a cleaner link exists; still extract ID
      const m = href.match(/\/status\/(\d+)/);
      if (m) return m[1];
    }

    // 3. Tweet detail focal tweet fallback via URL
    const urlMatch = location.pathname.match(/\/status\/(\d+)/);
    if (urlMatch) return urlMatch[1];

    return null;
  }

  function extractScreenNameFromArticle(article) {
    const link = article.querySelector('a[href*="/status/"]');
    if (link) {
      const m = (link.getAttribute('href') || '').match(/^\/([^/]+)\/status\/\d+/);
      if (m) return m[1];
    }
    return 'x_user';
  }

  function detectArticleMediaType(article, tweetId) {
    // Check cache first
    if (tweetId) {
      const cached = tweetMediaCache.get(tweetId);
      if (cached && cached.items.length > 0) {
        return cached.items.some((x) => x.type === 'animated_gif') ? 'gif' : 'video';
      }
      if (cached && cached.quotedTweetId) {
        const q = tweetMediaCache.get(cached.quotedTweetId);
        if (q && q.items.length > 0) {
          return q.items.some((x) => x.type === 'animated_gif') ? 'gif' : 'video';
        }
      }
    }

    // Check DOM indicators
    const videoEl = article.querySelector('video');
    if (videoEl) {
      const src = videoEl.currentSrc || videoEl.src || '';
      if (src.includes('tweet_video')) return 'gif';
      // Check GIF badge text rendered by X inside the video player container
      let player = videoEl.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]');
      if (!player) {
        let cur = videoEl.parentElement;
        for (let depth = 0; cur && cur !== article && depth < 6; depth++, cur = cur.parentElement) {
          if (/\bGIF\b/.test(cur.textContent || '')) {
            player = cur;
            break;
          }
        }
      }
      if (player && /\bGIF\b/.test(player.textContent || '')) return 'gif';
      return 'video';
    }

    if (
      article.querySelector('[data-testid="videoPlayer"]') ||
      article.querySelector('[data-testid="videoComponent"]') ||
      article.querySelector('[data-testid="playButton"]')
    ) {
      const player = article.querySelector('[data-testid="videoPlayer"], [data-testid="videoComponent"]');
      if (player && /\bGIF\b/.test(player.textContent || '')) return 'gif';
      return 'video';
    }

    return null;
  }

  function findTweetActionBar(article) {
    const groups = article.querySelectorAll('[role="group"]');
    // First pass: standard X logged-in testids
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      if (
        g.querySelector('[data-testid="reply"]') ||
        g.querySelector('[data-testid="like"]') ||
        g.querySelector('[data-testid="unlike"]') ||
        g.querySelector('[data-testid="bookmark"]')
      ) {
        return g;
      }
    }
    // Second pass: logged-out / stripped-testid X UI (action bar has >= 3 interactive buttons/links)
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      if (g.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]')) continue;
      const controls = g.querySelectorAll('button, a, [role="button"]');
      if (controls.length >= 3) {
        return g;
      }
    }
    return null;
  }

  function processArticle(article) {
    const tweetId = extractTweetIdFromArticle(article);
    const mediaKind = detectArticleMediaType(article, tweetId);
    const existingWrap = article.querySelector('.xmd-btn-wrap');

    if (!mediaKind) {
      // If React recycled this article node for a text-only tweet, remove stale button
      if (existingWrap) existingWrap.remove();
      return;
    }

    if (existingWrap) {
      const btn = existingWrap.querySelector('.xmd-action-btn');
      if (btn) {
        btn.dataset.xmdTweetId = tweetId || '';
        const badge = btn.querySelector('.xmd-badge-gif');
        if (mediaKind === 'gif' && !badge) {
          const span = document.createElement('span');
          span.className = 'xmd-badge-gif';
          span.textContent = 'GIF';
          btn.appendChild(span);
        } else if (mediaKind !== 'gif' && badge) {
          badge.remove();
        }
      }
      return;
    }

    const actionBar = findTweetActionBar(article);
    if (!actionBar) return;

    const wrap = document.createElement('div');
    wrap.className = 'xmd-btn-wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'xmd-action-btn';
    btn.title = mediaKind === 'gif' ? '下载动态图 / 转为 GIF' : '下载视频 / 转为 GIF';
    btn.setAttribute('aria-label', btn.title);
    btn.dataset.xmdTweetId = tweetId || '';
    btn.innerHTML = DOWNLOAD_ICON_SVG + (mediaKind === 'gif' ? '<span class="xmd-badge-gif">GIF</span>' : '');

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const currentId = btn.dataset.xmdTweetId || extractTweetIdFromArticle(article);
      openMediaPopover(btn, currentId, article);
    });

    wrap.appendChild(btn);
    actionBar.appendChild(wrap);
  }

  let scanScheduled = false;

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(() => {
      scanScheduled = false;
      scanTweets();
    }, 150);
  }

  function processModal(modal) {
    const urlMatch = location.pathname.match(/\/status\/(\d+)/);
    const tweetId = urlMatch ? urlMatch[1] : null;
    if (!tweetId) return;

    const actionBar = findTweetActionBar(modal);
    if (!actionBar || actionBar.closest('article')) return;

    const mediaKind = detectArticleMediaType(modal, tweetId);
    const existingWrap = actionBar.querySelector('.xmd-btn-wrap');
    if (!mediaKind) {
      if (existingWrap) existingWrap.remove();
      return;
    }

    if (existingWrap) {
      const btn = existingWrap.querySelector('.xmd-action-btn');
      if (btn) btn.dataset.xmdTweetId = tweetId;
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'xmd-btn-wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'xmd-action-btn';
    btn.title = mediaKind === 'gif' ? '下载动态图 / 转为 GIF' : '下载视频 / 转为 GIF';
    btn.setAttribute('aria-label', btn.title);
    btn.dataset.xmdTweetId = tweetId;
    btn.innerHTML = DOWNLOAD_ICON_SVG + (mediaKind === 'gif' ? '<span class="xmd-badge-gif">GIF</span>' : '');

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const currentId = btn.dataset.xmdTweetId || tweetId;
      openMediaPopover(btn, currentId, modal);
    });

    wrap.appendChild(btn);
    actionBar.appendChild(wrap);
  }

  function scanTweets() {
    const articles = document.querySelectorAll('article');
    for (let i = 0; i < articles.length; i++) {
      processArticle(articles[i]);
    }
    const modals = document.querySelectorAll('[aria-modal="true"]');
    for (let i = 0; i < modals.length; i++) {
      processModal(modals[i]);
    }
  }

  // ============================================================================
  // 12. Bootstrap in Browser
  // ============================================================================

  function bootstrap() {
    if (typeof GM_addStyle === 'function') {
      GM_addStyle(STYLES);
    } else {
      const style = document.createElement('style');
      style.textContent = STYLES;
      (document.head || document.documentElement).appendChild(style);
    }

    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('⚙ GIF 转换参数设置', openSettingsModal);
    }

    onMediaDiscoveredCallback = scheduleScan;

    // Close popover when clicking outside or pressing Escape
    document.addEventListener('click', (e) => {
      if (!activePopover) return;
      if (activePopover.contains(e.target)) return;
      if (activePopoverAnchor && activePopoverAnchor.contains(e.target)) return;
      closePopover();
    }, true);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && activePopover) {
        closePopover();
      }
    });

    // Observe dynamic timeline updates
    const observer = new MutationObserver(() => {
      scheduleScan();
    });

    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
      scanTweets();
    }
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
    } else {
      bootstrap();
    }
  }

  // Export internals for Node.js automated verification tests (no-op in browser)
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      GifEncoder,
      FrameQuantizer,
      GifLzwEncoder,
      extractMediaFromPayload,
      tweetMediaCache,
      calcSyndicationToken,
      parseResolutionFromUrl,
      buildFilename,
    };
  }
})();
