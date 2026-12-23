// Run with Electron after building the separate tests/browser entry. No user configuration.
const { app, BrowserWindow, protocol, net, ipcMain } = require('electron');
const fs = require('node:fs'); const path = require('node:path'); const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..'), output = path.join(root, 'docs', 'validation-3d');
fs.mkdirSync(output, { recursive: true }); app.setPath('userData', path.join(root, '.acceptance-renderer-profile'));
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
let win; const errors = [];
app.whenReady().then(async () => {
  protocol.handle('app', (request) => {
    const relative = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, '');
    const base = relative.startsWith('pet/bundled/') ? path.join(root, 'src', 'renderer', 'public', 'pets') : path.join(root, '.acceptance-dist');
    const file = path.resolve(base, relative.startsWith('pet/bundled/') ? relative.slice('pet/bundled/'.length) : relative);
    if (!file.startsWith(base + path.sep)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).href);
  });
  win = new BrowserWindow({ width: 480, height: 640, frame: false, show: true, webPreferences: { preload: path.join(__dirname, 'verify-3d-preload.cjs'), sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 2 && !message.includes('Electron Security Warning')) errors.push(message); });
  ipcMain.handle('acceptance:capture', async (_event, name) => {
    if (!/^(expression|state|interaction)-[a-z]+$/.test(name)) throw new Error('Invalid snapshot');
    const snapshot = await win.webContents.capturePage(); fs.writeFileSync(path.join(output, name + '.png'), snapshot.toPNG());
  });
  ipcMain.handle('acceptance:finish', async (_event, report) => {
    report.errors = errors; report.metrics = app.getAppMetrics().map((item) => ({ type: item.type, cpu: item.cpu, memory: item.memory }));
    fs.writeFileSync(path.join(output, 'renderer-acceptance.json'), JSON.stringify(report, null, 2));
    setTimeout(() => app.exit(report.passed && !errors.length ? 0 : 1), 50);
    return true;
  });
  await win.loadURL('app://host/pet3d.html');
});
setTimeout(() => { fs.writeFileSync(path.join(output, 'timeout.txt'), 'Renderer acceptance timed out'); app.exit(2); }, 60000);
