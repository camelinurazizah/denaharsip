/**
 * Server Web Lokal Otomatis - Disarpus Kab. Cirebon
 * Berbasis JavaScript / Node.js (Murni tanpa dependensi eksternal)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');

const ROOT_DIR = __dirname;
const DEFAULT_PORT = 8000;
const MAX_ATTEMPTS = 10;

// Muat Environment Variables dari berkas .env agar kredensial tetap rahasia di server
function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const content = fs.readFileSync(envPath, 'utf8');
    content.split(/\r?\n/).forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) return;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && !process.env[key]) {
        process.env[key] = val;
      }
    });
  } catch (err) {
    console.warn('[PERINGATAN] Gagal membaca .env:', err.message);
  }
}

loadDotEnv();
const tursoApiHandler = require('./api/turso');

function getLanIpAddresses() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!Array.isArray(addrs)) continue;
    for (const info of addrs) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue;

      const isVirtualName = /vethernet|wsl|virtualbox|vbox|vmware|docker|hyper-v|loopback|tailscale|zerotier/i.test(name);
      const isVirtualSubnet = /^192\.168\.56\./.test(info.address);
      const isVirtual = isVirtualName || isVirtualSubnet;

      let priority = 0;
      if (isVirtual) priority -= 100;
      else if (/^wi-?fi|wlan|wireless/i.test(name)) priority += 50;
      else if (/^ethernet/i.test(name)) priority += 20;

      candidates.push({ address: info.address, name, isVirtual, priority });
    }
  }
  candidates.sort((a, b) => b.priority - a.priority);
  const realAdapters = candidates.filter(c => !c.isVirtual);
  return (realAdapters.length > 0 ? realAdapters : candidates).map(c => c.address);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.sql': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

function startServer(port, attempt = 0) {
  if (attempt >= MAX_ATTEMPTS) {
    console.error(`[ERROR] Port ${DEFAULT_PORT} sampai ${DEFAULT_PORT + MAX_ATTEMPTS} sedang terpakai.`);
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
    // Bersihkan query string dan decode URL
    let safeUrl = decodeURI(req.url.split('?')[0]);

    // Proxy aman untuk Turso Database (/api/turso) menggunakan .env di sisi server
    if (safeUrl === '/api/turso') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        try {
          req.body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        } catch (e) {
          req.body = {};
        }
        const wrappedRes = {
          setHeader: (k, v) => res.setHeader(k, v),
          status: (code) => ({
            json: (data) => {
              res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(data));
            },
            end: (body = '') => {
              res.writeHead(code);
              res.end(body);
            }
          })
        };
        Promise.resolve(tursoApiHandler(req, wrappedRes)).catch((err) => {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err.message || 'Internal Server Error' }));
        });
      });
      return;
    }

    if (safeUrl === '/api/network-info') {
      const lanIps = getLanIpAddresses();
      const lanUrls = lanIps.map(ip => `http://${ip}:${port}/index.html`);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      res.end(JSON.stringify({
        port,
        primaryLanIp: lanIps[0] || null,
        primaryLanUrl: lanUrls[0] || null,
        lanUrls
      }));
      return;
    }

    if (safeUrl === '/' || safeUrl === '') {
      safeUrl = '/index.html';
    }

    const filePath = path.normalize(path.join(ROOT_DIR, safeUrl));

    // Cegah path traversal ke luar root direktori serta blokir akses langsung ke berkas sensitif (.env, server, dll.)
    const relPath = path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
    const baseName = path.basename(filePath);
    if (
      !filePath.startsWith(ROOT_DIR) ||
      baseName.startsWith('.') ||
      relPath.startsWith('api/') ||
      relPath === 'server.js' ||
      relPath === 'turso-schema.sql'
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Akses Ditolak');
      return;
    }

    fs.stat(filePath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Berkas tidak ditemukan: ' + safeUrl);
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      res.writeHead(200, {
        'Content-Type': contentType,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache'
      });

      fs.createReadStream(filePath).pipe(res);
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      startServer(port + 1, attempt + 1);
    } else {
      console.error('[ERROR]', err.message);
    }
  });

  server.listen(port, () => {
    const url = `http://localhost:${port}/index.html`;
    const lanIps = getLanIpAddresses();
    const lanUrl = lanIps[0] ? `http://${lanIps[0]}:${port}/index.html` : null;
    console.log('='.repeat(70));
    console.log('   SISTEM INFORMASI DENAH INTERAKTIF & TUR PANORAMA FASILITAS');
    console.log('   Dinas Kearsipan dan Perpustakaan Kabupaten Cirebon');
    console.log('='.repeat(70));
    console.log(`\n[OK] Server aktif di   : http://localhost:${port}`);
    console.log(`[OK] Membuka peramban : ${url}`);
    if (lanUrl) {
      console.log(`[OK] Akses HP (1 Wi-Fi): ${lanUrl}`);
    }
    console.log('\nPetunjuk:');
    console.log(' - Halaman Publik : ' + url);
    if (lanUrl) {
      console.log(' - QR / HP (LAN)  : ' + lanUrl);
    }
    console.log(` - Panel Admin    : http://localhost:${port}/admin.html`);
    console.log(' - Tekan Ctrl + C di terminal ini untuk mematikan server.\n');

    // Buka browser otomatis di Windows
    const startCmd = process.platform === 'win32' ? 'start' : 'xdg-open';
    exec(`${startCmd} "" "${url}"`);
  });
}

// Tangani penutupan bersih dengan Ctrl+C
process.on('SIGINT', () => {
  console.log('\n[INFO] Server dimatikan dengan aman. Sampai jumpa!');
  process.exit(0);
});

startServer(DEFAULT_PORT);

