const express = require('express');
const path = require('path');
const multer = require('multer');
const axios = require('axios');
const { ProxyAgent } = require('proxy-agent');

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

const PORT = process.env.PORT || 3000;
const TIMEOUT = 4500;
const CONCURRENCY = 50;

const TEST_URLS = [
  'http://checkip.amazonaws.com',
  'http://httpbin.org/ip',
];

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

async function tryProtocol(proxyUrl) {
  const agent = new ProxyAgent({
    getProxyForUrl: () => proxyUrl,
    timeout: TIMEOUT,
  });

  for (const url of TEST_URLS) {
    try {
      const response = await axios.get(url, {
        httpAgent: agent,
        httpsAgent: agent,
        proxy: false,
        timeout: TIMEOUT,
        maxRedirects: 2,
        validateStatus: (status) => status >= 200 && status < 400,
      });

      const body = String(response.data || '').trim();
      if (body.length > 0) {
        return true;
      }
    } catch {
      // Subukan ang susunod na test URL
    }
  }

  return false;
}

async function checkProxy(rawLine) {
  const line = rawLine.trim();
  if (!line || line.startsWith('#')) return null;

  if (line.includes('://')) {
    const ok = await tryProtocol(line);
    return ok ? line : null;
  }

  const candidates = [
    `socks5://${line}`,
    `socks4://${line}`,
    `http://${line}`,
  ];

  for (const candidate of candidates) {
    const ok = await tryProtocol(candidate);
    if (ok) {
      return candidate;
    }
  }

  return null;
}

app.post('/api/clean', upload.single('proxyFile'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Pumili muna ng .txt file.' });
  }

  const rawText = req.file.buffer.toString('utf-8');
  const uniqueLines = [
    ...new Set(
      rawText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    ),
  ];

  if (uniqueLines.length === 0) {
    return res.status(400).json({ error: 'Walang laman na valid lines ang .txt file.' });
  }

  const working = [];
  console.log(`[START] Checking ${uniqueLines.length} proxies...`);

  for (let i = 0; i < uniqueLines.length; i += CONCURRENCY) {
    const batch = uniqueLines.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(checkProxy));
    working.push(...results.filter(Boolean));
  }

  console.log(`[DONE] ${working.length}/${uniqueLines.length} working.`);

  return res.json({
    ok: true,
    total: uniqueLines.length,
    working,
  });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});