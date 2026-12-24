'use strict';
const { app, BrowserWindow, dialog } = require('electron');
const path = require('path');
const { createServer } = require('./server');

const PORT = 3737;
let mainWindow = null;

// Single instance: a second launch focuses the running window instead of
// crashing with EADDRINUSE on port 3737.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    const dataDir = path.join(app.getPath('userData'), 'data');
    const { server } = createServer(dataDir);
    server.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        dialog.showErrorBox('حورص شغال بالفعل',
          'برنامج حورص مفتوح بالفعل على الجهاز ده. اقفل النسخة المفتوحة الأول وبعدين افتحه تاني.');
      } else {
        dialog.showErrorBox('حورص', 'حصلت مشكلة في تشغيل البرنامج. اقفله وافتحه تاني.');
      }
      app.quit();
    });
    // LAN: owner's phone on the same Wi-Fi can open http://<PC-IP>:3737
    server.listen(PORT, '0.0.0.0', () => {
      mainWindow = new BrowserWindow({ width: 1400, height: 900, autoHideMenuBar: true, title: 'حورص' });
      mainWindow.loadURL('http://localhost:' + PORT);
      mainWindow.on('closed', () => { mainWindow = null; });
    });
  });
  app.on('window-all-closed', () => app.quit());
}
