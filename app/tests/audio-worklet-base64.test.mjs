import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base64Encode } from '../src/renderer/voice/audio-io.js';

// 回归保护:AudioWorklet 无 btoa,worklet 自带的 base64 必须与标准实现逐字节一致,
// 否则真机麦克风采集静默(历史致命 bug)。对照 Node Buffer 的 base64。
function nodeB64(bytes, len) {
  return Buffer.from(bytes.subarray(0, len)).toString('base64');
}

test('空字节 -> 空串', () => {
  assert.equal(base64Encode(new Uint8Array(0), 0), '');
});

test('固定样例: Man / Ma / M (RFC 4648)', () => {
  const cases = [
    { ascii: 'M', expect: 'TQ==' },
    { ascii: 'Ma', expect: 'TWE=' },
    { ascii: 'Man', expect: 'TWFu' },
  ];
  for (const c of cases) {
    const bytes = new TextEncoder().encode(c.ascii);
    assert.equal(base64Encode(bytes, bytes.length), c.expect);
  }
});

test('长度 0..30 全覆盖,与 Node base64 一致', () => {
  const data = new Uint8Array(30);
  for (let i = 0; i < 30; i++) data[i] = (i * 37 + 3) & 0xff;
  for (let len = 0; len <= 30; len++) {
    assert.equal(base64Encode(data, len), nodeB64(data, len), `len=${len}`);
  }
});

test('随机 2048 字节(模拟一帧 PCM),与 Node base64 一致', () => {
  const data = new Uint8Array(2048);
  let seed = 123456789;
  for (let i = 0; i < data.length; i++) {
    // 确定性 LCG,无需依赖 crypto
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    data[i] = seed & 0xff;
  }
  assert.equal(base64Encode(data, data.length), nodeB64(data, data.length));
});

test('含高位字节(0x00/0xFF/0x80)不被符号扩展破坏', () => {
  const data = new Uint8Array([0x00, 0xff, 0x80, 0x7f, 0x01, 0xfe]);
  assert.equal(base64Encode(data, data.length), nodeB64(data, data.length));
});

test('采集 worklet 直接送出 PCM 字节,不再先编成 base64', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/renderer/voice/audio-io.js', import.meta.url), 'utf8');
  assert.match(src, /postMessage\(\{\s*pcm:\s*copy\.buffer/);
  assert.doesNotMatch(src, /postMessage\(\{\s*pcm:\s*base64Encode/);
});
