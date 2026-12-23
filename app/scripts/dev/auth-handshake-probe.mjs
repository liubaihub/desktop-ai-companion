// 临时鉴权握手验证脚本(用完即删)
import WebSocket from 'ws';

const URL = 'ws://127.0.0.1:8797';

function tryConnect(label, url, expectAccepted) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let result = '';
    ws.on('open', () => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'hello') result = 'hello-received';
      });
      setTimeout(() => { try { ws.close(); } catch {}; }, 500);
    });
    ws.on('unexpected-response', (_req, res) => {
      result = `http-${res.statusCode}`;
    });
    ws.on('close', (code, reason) => {
      const accepted = result === 'hello-received';
      const pass = accepted === expectAccepted;
      console.log(
        `${pass ? 'PASS' : 'FAIL'} | ${label} | code=${code} reason=${reason} httpResult=${result} accepted=${accepted}`
      );
      resolve(pass);
    });
    ws.on('error', () => {});
  });
}

let allPass = true;
// 1) 无 token: 期望被拒(WS 1008 在 websockets 实现里是握手后关闭)
allPass = (await tryConnect('no-token', URL, false)) && allPass;
// 2) 错误 token: 期望被拒
allPass = (await tryConnect('wrong-token', `${URL}/?token=wrong-token-value`, false)) && allPass;
// 3) 正确 token: 期望通过
allPass = (await tryConnect('correct-token', `${URL}/?token=test-secret-token-123456`, true)) && allPass;

console.log(allPass ? 'ALL_AUTH_TESTS_PASS' : 'AUTH_TESTS_FAILED');
process.exit(allPass ? 0 : 1);
