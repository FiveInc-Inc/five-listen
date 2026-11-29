import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.js";

function createMockR2(files) {
  return {
    async head(key) {
      const buf = files[key];
      if (!buf) return null;
      return { size: buf.byteLength, httpEtag: `"etag-${key}"` };
    },
    async get(key, opts) {
      const buf = files[key];
      if (!buf) return null;
      let slice = buf;
      if (opts && opts.range) {
        slice = buf.subarray(opts.range.offset, opts.range.offset + opts.range.length);
      }
      return {
        size: buf.byteLength,
        httpEtag: `"etag-${key}"`,
        body: slice,
        async text() {
          return new TextDecoder().decode(slice);
        },
      };
    },
  };
}

test("Worker serves MP3 from R2 AUDIO_BUCKET with full response and iOS Safari HTTP 206 Range support", async () => {
  const mp3Bytes = new Uint8Array(200);
  for (let i = 0; i < 200; i++) mp3Bytes[i] = i;

  const manifestBytes = new TextEncoder().encode(
    JSON.stringify({
      baseUrl: "https://old-domain.example",
      available: { us: [1, 2, 3, 4, 5, 6], uk: [1, 2, 3, 4, 5, 6] },
    })
  );

  const env = {
    AUDIO_BUCKET: createMockR2({
      "manifest.json": manifestBytes,
      "us/L1-0001.mp3": mp3Bytes,
    }),
  };

  // 1. manifest.json 應強制改為同網域 baseUrl=""
  const mRes = await worker.fetch(new Request("https://five-listen.fiveinc.studio/audio/manifest.json"), env, {});
  assert.equal(mRes.status, 200);
  const mJson = await mRes.json();
  assert.equal(mJson.baseUrl, "");
  assert.deepEqual(mJson.available.us, [1, 2, 3, 4, 5, 6]);

  // 2. 完整 MP3 讀取回 200 + immutable 快取
  const fullRes = await worker.fetch(new Request("https://five-listen.fiveinc.studio/audio/us/L1-0001.mp3"), env, {});
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get("Content-Type"), "audio/mpeg");
  assert.equal(fullRes.headers.get("Accept-Ranges"), "bytes");
  assert.equal((await fullRes.arrayBuffer()).byteLength, 200);

  // 3. iOS Safari Range 探測 bytes=0-9 -> 回 206 Partial Content 與精準 10 bytes
  const partRes = await worker.fetch(
    new Request("https://five-listen.fiveinc.studio/audio/us/L1-0001.mp3", {
      headers: { Range: "bytes=0-9" },
    }),
    env,
    {}
  );
  assert.equal(partRes.status, 206);
  assert.equal(partRes.headers.get("Content-Range"), "bytes 0-9/200");
  assert.equal((await partRes.arrayBuffer()).byteLength, 10);

  // 4. 非法路徑防路徑穿越 -> 404
  const badRes = await worker.fetch(new Request("https://five-listen.fiveinc.studio/audio/../secret.txt"), env, {});
  assert.equal(badRes.status, 404);
});
