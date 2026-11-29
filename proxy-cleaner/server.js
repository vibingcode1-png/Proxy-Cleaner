const express = require('express');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const axios = require('axios');
const nodemailer = require('nodemailer');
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

const GMAIL_USER = process.env.GMAIL_USER || 'vibingcode1@gmail.com';
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD || 'rpei bhpw etxg tpgd';

const jobs = new Map();

const mailer = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: GMAIL_USER,
    pass: GMAIL_APP_PASSWORD,
  },
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.get('/api/status/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Hindi nahanap ang job.' });
  }
  return res.json(job);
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

async function sendResultEmail(recipientEmail, totalCount, workingProxies) {
  const workingCount = workingProxies.length;
  const bodyText = workingCount > 0
    ? `Total Checked: ${totalCount}\nWorking Proxies: ${workingCount}\n\n${workingProxies.join('\n')}`
    : `Total Checked: ${totalCount}\nWorking Proxies: 0\n\nWalang gumana sa listahan.`;

  await mailer.sendMail({
    from: `"Proxy Cleaner" <${GMAIL_USER}>`,
    to: recipientEmail,
    subject: `Working Proxies (${workingCount}/${totalCount})`,
    text: bodyText,
  });
}

async function runBackgroundJob(jobId, email, uniqueLines) {
  const job = jobs.get(jobId);
  if (!job) return;

  const working = [];
  job.status = 'checking';
  console.log(`[JOB ${jobId}] Start checking ${uniqueLines.length} proxies for ${email}...`);

  try {
    for (let i = 0; i < uniqueLines.length; i += CONCURRENCY) {
      const batch = uniqueLines.slice(i, i + CONCURRENCY);
      const results = await Promise.all(batch.map(checkProxy));
      working.push(...results.filter(Boolean));
      job.checked = Math.min(i + batch.length, uniqueLines.length);
      job.workingCount = working.length;
    }

    job.status = 'sending_email';
    console.log(`[JOB ${jobId}] Done checking (${working.length}/${uniqueLines.length}). Sending email...`);

    await sendResultEmail(email, uniqueLines.length, working);

    job.status = 'completed';
    job.finishedAt = new Date().toISOString();
    console.log(`[JOB ${jobId}] Email sent to ${email}.`);
  } catch (err) {
    job.status = 'failed';
    job.error = err.message || 'Nagka-error sa background processing o email sending.';
    console.error(`[JOB ${jobId}] Error:`, job.error);
  }
}

app.post('/api/clean', upload.single('proxyFile'), (req, res) => {
  const email = String(req.body?.email || '').trim();

  if (!email) {
    return res.status(400).json({ error: 'Ilagay muna ang Gmail mo.' });
  }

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

  const jobId = crypto.randomUUID();
  jobs.set(jobId, {
    jobId,
    email,
    total: uniqueLines.length,
    checked: 0,
    workingCount: 0,
    status: 'queued',
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  });

  setImmediate(() => {
    runBackgroundJob(jobId, email, uniqueLines);
  });

  return res.status(202).json({
    ok: true,
    jobId,
    total: uniqueLines.length,
    message: 'Started in background. Kahit i-close mo ang tab, magtutuloy ito at magse-send sa Gmail mo.',
  });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});