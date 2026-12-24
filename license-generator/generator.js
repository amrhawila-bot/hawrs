'use strict';
/*
 * حورص - مولّد أكواد التفعيل (برنامج منفصل تمامًا، لعمرو فقط)
 * لا يُنسخ للعميل ولا يدخل في ملف التثبيت.
 *
 * أول مرة:  node generator.js init
 *   ينشئ المفتاح الخاص في .private-key.pem (عندك أنت بس)
 *   ويكتب المفتاح العام في ../src/activation-public-key.pem
 *   بعدها ابني ملف التثبيت.
 * الاستخدام: node generator.js serve   ثم افتح http://localhost:3738
 * أو:        node generator.js code <MACHINE-ID>
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const privatePath = process.env.HAWRS_PRIVATE_KEY_PATH || path.join(__dirname, '.private-key.pem');
const publicOut = path.join(__dirname, '..', 'src', 'activation-public-key.pem');

function init() {
  if (fs.existsSync(privatePath)) {
    console.error('المفتاح الخاص موجود بالفعل. لو عملت واحد جديد، الأكواد القديمة مش هتشتغل على نسخ جديدة.');
    console.error('لو متأكد إنك عايز تبدأ من الصفر، امسح الملف بنفسك الأول:', privatePath);
    process.exit(1);
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(publicOut, publicKey.export({ type: 'spki', format: 'pem' }));
  console.log('تم. المفتاح الخاص عندك في:', privatePath);
  console.log('المفتاح العام اتكتب في:', publicOut);
  console.log('خد نسخة احتياطية من المفتاح الخاص في مكان سري. لو ضاع أو اتغير، مش هتعرف تعمل أكواد تفعيل للنسخ اللي اتبنت بالمفتاح العام الحالي.');
}

function makeCode(machineId) {
  const mid = String(machineId || '').trim().toUpperCase();
  if (!/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/.test(mid)) throw new Error('رقم الجهاز شكله غلط. الشكل: XXXX-XXXX-XXXX-XXXX');
  if (!fs.existsSync(privatePath)) throw new Error('المفتاح الخاص غير موجود. شغّل الأول: node generator.js init');
  const sig = crypto.sign(null, Buffer.from('HAWRS-ACTIVATE:' + mid), fs.readFileSync(privatePath, 'utf8'));
  return sig.toString('base64url');
}

function serve() {
  const port = 3738;
  http.createServer((req, res) => {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => body += c);
      req.on('end', () => {
        try {
          const mid = new URLSearchParams(body).get('machine_id');
          const code = makeCode(mid);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(page(`<p>كود التفعيل للجهاز <b dir="ltr">${mid}</b>:</p>
            <textarea rows="3" style="width:100%" dir="ltr" onclick="this.select()">${code}</textarea>
            <p>ابعت الكود ده للعميل يكتبه في شاشة التفعيل.</p>`));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(page('<p style="color:#c62828;font-weight:800">' + e.message + '</p>'));
        }
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page(''));
  }).listen(port, '127.0.0.1', () => console.log('مولّد أكواد حورص شغال على http://localhost:' + port + ' (على جهازك أنت بس)'));
}
function page(extra) {
  return `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
  <body style="font-family:Tahoma,Arial;max-width:560px;margin:8vh auto;padding:20px;font-size:19px">
  <h1>مولّد أكواد تفعيل حورص</h1><p>البرنامج ده ليك أنت بس يا هندسة، ما تبعتوش لأي عميل.</p>
  <form method="post"><label>رقم جهاز العميل</label>
  <input name="machine_id" dir="ltr" placeholder="XXXX-XXXX-XXXX-XXXX" style="width:100%;padding:13px;font-size:20px;margin:8px 0">
  <button style="width:100%;padding:14px;font-size:20px;font-weight:800;background:#0a9d6c;color:#fff;border:0;border-radius:10px">اعمل كود التفعيل</button></form>
  ${extra}</body></html>`;
}

const cmd = process.argv[2] || 'serve';
if (cmd === 'init') init();
else if (cmd === 'code') { try { console.log(makeCode(process.argv[3])); } catch (e) { console.error(e.message); process.exit(1); } }
else serve();
