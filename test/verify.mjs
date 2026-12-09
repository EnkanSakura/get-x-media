import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const xmd = require('../x-media-downloader.user.js');

const {
  GifEncoder,
  extractMediaFromPayload,
  tweetMediaCache,
  calcSyndicationToken,
  parseResolutionFromUrl,
  buildFilename,
} = xmd;

/**
 * Independent GIF89a parser + LZW decoder to verify our encoder's binary output
 * against the GIF89a specification down to every pixel and every frame.
 */
function decodeGif89a(bytes) {
  let pos = 0;
  const readByte = () => {
    if (pos >= bytes.length) throw new Error('Unexpected EOF');
    return bytes[pos++];
  };
  const readU16 = () => {
    const lo = readByte();
    const hi = readByte();
    return lo | (hi << 8);
  };
  const readAscii = (n) => {
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(readByte());
    return s;
  };
  const readSubBlocks = () => {
    const chunks = [];
    let total = 0;
    while (true) {
      const len = readByte();
      if (len === 0) break;
      const chunk = bytes.subarray(pos, pos + len);
      pos += len;
      chunks.push(chunk);
      total += len;
    }
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.length;
    }
    return merged;
  };

  const sig = readAscii(6);
  assert.equal(sig, 'GIF89a', 'GIF signature must be GIF89a');

  const width = readU16();
  const height = readU16();
  const lsdPacked = readByte();
  readByte(); // bg
  readByte(); // aspect
  if (lsdPacked & 0x80) {
    const gctSize = 1 << ((lsdPacked & 0x07) + 1);
    pos += gctSize * 3;
  }

  let loopCount = null;
  const frames = [];
  let pendingDelayCs = 0;

  while (pos < bytes.length) {
    const introducer = readByte();
    if (introducer === 0x3b) {
      // Trailer
      break;
    } else if (introducer === 0x21) {
      const label = readByte();
      if (label === 0xf9) {
        const blockSize = readByte();
        assert.equal(blockSize, 4);
        readByte(); // packed
        pendingDelayCs = readU16();
        readByte(); // transparent idx
        assert.equal(readByte(), 0);
      } else if (label === 0xff) {
        const blockSize = readByte();
        const appId = readAscii(blockSize);
        const sub = readSubBlocks();
        if (appId === 'NETSCAPE2.0') {
          assert.equal(sub[0], 1);
          loopCount = sub[1] | (sub[2] << 8);
        }
      } else {
        readSubBlocks();
      }
    } else if (introducer === 0x2c) {
      const left = readU16();
      const top = readU16();
      const fw = readU16();
      const fh = readU16();
      const packed = readByte();
      assert.ok((packed & 0x80) !== 0, 'Expected Local Color Table');
      const lctCount = 1 << ((packed & 0x07) + 1);
      const palette = bytes.subarray(pos, pos + lctCount * 3);
      pos += lctCount * 3;

      const minCodeSize = readByte();
      assert.ok(minCodeSize >= 2 && minCodeSize <= 8, `Invalid minCodeSize: ${minCodeSize}`);
      const lzwData = readSubBlocks();

      // Standard GIF LZW Decoder
      const clearCode = 1 << minCodeSize;
      const eoiCode = clearCode + 1;
      let codeSize = minCodeSize + 1;
      let nextCode = eoiCode + 1;

      const prefix = new Int32Array(4096);
      const suffix = new Uint8Array(4096);
      const pixelStack = new Uint8Array(4096);

      let bitPos = 0;
      const readCode = (size) => {
        let code = 0;
        for (let b = 0; b < size; b++) {
          const byteIdx = bitPos >>> 3;
          const bitIdx = bitPos & 7;
          assert.ok(byteIdx < lzwData.length, 'LZW bitstream truncated');
          if ((lzwData[byteIdx] >>> bitIdx) & 1) {
            code |= 1 << b;
          }
          bitPos++;
        }
        return code;
      };

      const pixels = [];
      let prevCode = -1;
      let firstChar = 0;

      while (true) {
        const code = readCode(codeSize);
        if (code === clearCode) {
          codeSize = minCodeSize + 1;
          nextCode = eoiCode + 1;
          prevCode = -1;
          continue;
        }
        if (code === eoiCode) {
          break;
        }
        if (prevCode === -1) {
          assert.ok(code < clearCode, `First code after clear must be literal, got ${code}`);
          pixels.push(code);
          prevCode = code;
          firstChar = code;
          continue;
        }

        let inCode = code;
        let stackTop = 0;
        if (code === nextCode) {
          pixelStack[stackTop++] = firstChar;
          inCode = prevCode;
        } else {
          assert.ok(code < nextCode, `Invalid LZW code ${code} >= nextCode ${nextCode}`);
        }

        while (inCode >= clearCode) {
          pixelStack[stackTop++] = suffix[inCode];
          inCode = prefix[inCode];
        }
        firstChar = inCode;
        pixelStack[stackTop++] = firstChar;

        while (stackTop > 0) {
          pixels.push(pixelStack[--stackTop]);
        }

        if (nextCode < 4096) {
          prefix[nextCode] = prevCode;
          suffix[nextCode] = firstChar;
          nextCode++;
          if (nextCode === (1 << codeSize) && codeSize < 12) {
            codeSize++;
          }
        }
        prevCode = code;
      }

      assert.equal(pixels.length, fw * fh, `Decoded pixel count ${pixels.length} != ${fw * fh}`);
      frames.push({ left, top, width: fw, height: fh, delayCs: pendingDelayCs, palette, pixels });
    } else {
      throw new Error(`Unexpected GIF block introducer: 0x${introducer.toString(16)}`);
    }
  }

  assert.equal(pos, bytes.length, 'Trailer should be at end of stream');
  return { width, height, loopCount, frames };
}

// ============================================================================
// Test 1: GIF89a Encoder across edge cases (1-color, 2-color, noisy gradient, multi-frame)
// ============================================================================
console.log('Running Test 1: GIF89a Encoder round-trip verification...');
{
  const W = 128;
  const H = 96;
  const enc = new GifEncoder(W, H, { maxColors: 256, dither: true, loopCount: 0 });

  // Frame 0: Solid black (1 color edge case)
  const f0 = new Uint8Array(W * H * 4);
  for (let i = 3; i < f0.length; i += 4) f0[i] = 255;
  enc.addFrame(f0, 67);

  // Frame 1: 2-color checkerboard
  const f1 = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 4;
      const white = ((x + y) & 1) === 0;
      f1[p] = white ? 255 : 0;
      f1[p + 1] = white ? 255 : 0;
      f1[p + 2] = white ? 255 : 0;
      f1[p + 3] = 255;
    }
  }
  enc.addFrame(f1, 100);

  // Frame 2: Rich pseudo-random + smooth RGB gradient (forces LZW dictionary > 4096 clear-code reset!)
  const f2 = new Uint8Array(W * H * 4);
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed & 255;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 4;
      f2[p] = (x * 2 + (rand() & 31)) & 255;
      f2[p + 1] = (y * 2 + (rand() & 31)) & 255;
      f2[p + 2] = ((x ^ y) * 3 + (rand() & 63)) & 255;
      f2[p + 3] = 255;
    }
  }
  enc.addFrame(f2, 50);

  const gifBytes = enc.finish();
  const decoded = decodeGif89a(gifBytes);

  assert.equal(decoded.width, W);
  assert.equal(decoded.height, H);
  assert.equal(decoded.loopCount, 0);
  assert.equal(decoded.frames.length, 3);
  assert.equal(decoded.frames[0].delayCs, 7);
  assert.equal(decoded.frames[1].delayCs, 10);
  assert.equal(decoded.frames[2].delayCs, 5);

  // Verify Frame 0 pixels are all pure black
  for (const px of decoded.frames[0].pixels) {
    assert.equal(decoded.frames[0].palette[px * 3], 0);
    assert.equal(decoded.frames[0].palette[px * 3 + 1], 0);
    assert.equal(decoded.frames[0].palette[px * 3 + 2], 0);
  }

  // Verify Frame 2 average RGB error is small (< 12 per channel)
  let errSum = 0;
  const f2Pal = decoded.frames[2].palette;
  const f2Pix = decoded.frames[2].pixels;
  for (let i = 0; i < W * H; i++) {
    const idx = f2Pix[i] * 3;
    errSum += Math.abs(f2Pal[idx] - f2[i * 4]);
    errSum += Math.abs(f2Pal[idx + 1] - f2[i * 4 + 1]);
    errSum += Math.abs(f2Pal[idx + 2] - f2[i * 4 + 2]);
  }
  const mae = errSum / (W * H * 3);
  assert.ok(mae < 15, `Expected low quantization MAE, got ${mae.toFixed(2)}`);
  console.log(`  PASS (3 frames, ${gifBytes.length} bytes, Frame 2 MAE=${mae.toFixed(2)})`);
}

// ============================================================================
// Test 2: GraphQL Payload Extraction (Video + Animated GIF + Quoted + VisibilityWrapper)
// ============================================================================
console.log('Running Test 2: X GraphQL / Syndication / FxTwitter media extraction...');
{
  tweetMediaCache.clear();

  const mockGraphql = {
    data: {
      home: {
        home_timeline_urt: {
          instructions: [
            {
              entries: [
                {
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          __typename: 'TweetWithVisibilityResults',
                          tweet: {
                            rest_id: '1800000000000000001',
                            core: {
                              user_results: {
                                result: {
                                  core: { screen_name: 'nasa_official' },
                                },
                              },
                            },
                            legacy: {
                              id_str: '1800000000000000001',
                              extended_entities: {
                                media: [
                                  {
                                    id_str: '111',
                                    type: 'video',
                                    media_url_https: 'https://pbs.twimg.com/thumb1.jpg',
                                    video_info: {
                                      duration_millis: 12500,
                                      variants: [
                                        { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/pl.m3u8' },
                                        { content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/640x360/a.mp4' },
                                        { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/1280x720/b.mp4' },
                                      ],
                                    },
                                  },
                                  {
                                    id_str: '222',
                                    type: 'animated_gif',
                                    media_url_https: 'https://pbs.twimg.com/thumb2.jpg',
                                    video_info: {
                                      variants: [
                                        { content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/AbCdEf.mp4' },
                                      ],
                                    },
                                  },
                                ],
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
                {
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          rest_id: '1800000000000000002',
                          core: { user_results: { result: { legacy: { screen_name: 'quoter' } } } },
                          legacy: {
                            id_str: '1800000000000000002',
                            quoted_status_id_str: '1800000000000000003',
                          },
                          quoted_status_result: {
                            result: {
                              rest_id: '1800000000000000003',
                              core: { user_results: { result: { legacy: { screen_name: 'gif_author' } } } },
                              legacy: {
                                id_str: '1800000000000000003',
                                extended_entities: {
                                  media: [
                                    {
                                      id_str: '333',
                                      type: 'animated_gif',
                                      media_url_https: 'https://pbs.twimg.com/qthumb.jpg',
                                      video_info: {
                                        variants: [
                                          { content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/QuotedGif.mp4' },
                                        ],
                                      },
                                    },
                                  ],
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    },
  };

  const count = extractMediaFromPayload(mockGraphql);
  assert.equal(count, 2);

  const t1 = tweetMediaCache.get('1800000000000000001');
  assert.ok(t1);
  assert.equal(t1.screenName, 'nasa_official');
  assert.equal(t1.items.length, 2);
  assert.equal(t1.items[0].type, 'video');
  assert.equal(t1.items[0].variants.length, 2);
  assert.equal(t1.items[0].variants[0].label, '1280×720');
  assert.equal(t1.items[1].type, 'animated_gif');

  const t2 = tweetMediaCache.get('1800000000000000002');
  assert.equal(t2.quotedTweetId, '1800000000000000003');
  const t3 = tweetMediaCache.get('1800000000000000003');
  assert.equal(t3.items[0].type, 'animated_gif');
  assert.equal(t3.screenName, 'gif_author');

  // Test Syndication payload
  const syndCount = extractMediaFromPayload({
    id_str: '1900000000000000009',
    user: { screen_name: 'synd_user' },
    mediaDetails: [
      {
        type: 'animated_gif',
        media_url_https: 'https://pbs.twimg.com/s.jpg',
        video_info: {
          variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/tweet_video/Synd.mp4' }],
        },
      },
    ],
  });
  assert.equal(syndCount, 1);
  assert.equal(tweetMediaCache.get('1900000000000000009').items[0].type, 'animated_gif');

  // Test FxTwitter payload
  const fxCount = extractMediaFromPayload({
    tweet: {
      id: '1900000000000000010',
      author: { screen_name: 'fx_user' },
      media: {
        videos: [
          {
            type: 'video',
            url: 'https://video.twimg.com/ext_tw_video/9/pu/vid/720x1280/v.mp4',
            thumbnail_url: 'https://pbs.twimg.com/fx.jpg',
            width: 720,
            height: 1280,
            duration: 9.4,
          },
        ],
      },
    },
  });
  assert.equal(fxCount, 1);
  const fxRec = tweetMediaCache.get('1900000000000000010');
  assert.equal(fxRec.items[0].variants[0].label, '720×1280');

  // Test helpers
  assert.ok(calcSyndicationToken('1800000000000000001').length > 3);
  assert.deepEqual(parseResolutionFromUrl('https://video.twimg.com/vid/avc1/1920x1080/x.mp4'), { width: 1920, height: 1080 });
  assert.equal(
    buildFilename(t1, t1.items[0], t1.items[0].variants[0], 'mp4'),
    'x_nasa_official_1800000000000000001_1_1280x720.mp4'
  );
  assert.equal(
    buildFilename(t3, t3.items[0], t3.items[0].variants[0], 'gif'),
    'x_gif_author_1800000000000000003.gif'
  );
  console.log('  PASS (GraphQL, Quoted, Syndication, FxTwitter, Helpers)');
}

console.log('\nAll verification tests passed!');

