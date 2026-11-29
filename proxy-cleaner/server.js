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

// Recommended timeout: 4500ms para hindi masayang ang mas mabagal na working proxies
const TIMEOUT = Number(process.env.PROXY_TIMEOUT) || 4500;
const FALLBACK_TIMEOUT = Number(process.env.PROXY_FALLBACK_TIMEOUT) || 3000;
const CONCURRENCY = Number(process.env.PROXY_CONCURRENCY) || 100;
const LOG_EVERY = 2000;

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

async function trySingleUrl(proxyUrl, testUrl, attemptTimeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), attemptTimeout);

  const agent = new ProxyAgent({
    getProxyForUrl: () => proxyUrl,
    timeout: attemptTimeout,
  });

  try {
    const response = await axios.get(testUrl, {
      httpAgent: agent,
      httpsAgent: agent,
      proxy: false,
      timeout: attemptTimeout,
      signal: controller.signal,
      maxRedirects: 1,
      validateStatus: (status) => status >= 200 && status < 400,
    });

    const body = String(response.data || '').trim();
    return body.length > 0;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    if (typeof agent.destroy === 'function') {
      agent.destroy();
    }
  }
}

async function tryProtocolBalanced(proxyUrl) {
  const firstOk = await trySingleUrl(proxyUrl, TEST_URLS[0], TIMEOUT);
  if (firstOk) return true;

  if (TEST_URLS[1]) {
    return trySingleUrl(proxyUrl, TEST_URLS[1], FALLBACK_TIMEOUT);
  }

  return false;
}

async function checkProxy(rawLine) {
  const line = rawLine.trim();
  if (!line || line.startsWith('#')) return null;

  if (line.includes('://')) {
    const ok = await tryProtocolBalanced(line);
    return ok ? line : null;
  }

  const candidates = [
    `http://${line}`,
    `socks5://${line}`,
    `socks4://${line}`,
  ];

  const results = await Promise.all(
    candidates.map(async (candidate) => {
      const ok = await tryProtocolBalanced(candidate);
      return ok ? candidate : null;
    })
  );

  return results.find(Boolean) || null;
}

async function sendResultEmail(recipientEmail, totalCount, workingProxies) {
  const workingCount = workingProxies.length;
  const bodyText = workingCount > 0
    ? `Total Checked: ${totalCount}\nWorking Proxies: ${workingCount}\n\nNaka-attach sa email na ito ang working-proxies.txt.`
    : `Total Checked: ${totalCount}\nWorking Proxies: 0\n\nWalang gumana sa listahan.`;

  const mailOptions = {
    from: `"Proxy Cleaner" <${GMAIL_USER}>`,
    to: recipientEmail,
    subject: `Working Proxies (${workingCount}/${totalCount})`,
    text: bodyText,
  };

  if (workingCount > 0) {
    mailOptions.attachments = [
      {
        filename: 'working-proxies.txt',
        content: workingProxies.join('\n'),
        contentType: 'text/plain; charset=utf-8',
      },
    ];
  }

  await mailer.sendMail(mailOptions);
}

async function runBackgroundJob(jobId, email, uniqueLines) {
  const job = jobs.get(jobId);
  if (!job) return;

  const working = [];
  job.status = 'checking';
  let lastLogged = 0;
  console.log(`[JOB ${jobId}] Start checking ${uniqueLines.length} proxies (concurrency=${CONCURRENCY}, timeout=${TIMEOUT}ms, fallback=${FALLBACK_TIMEOUT}ms) for ${email}...`);

  try {
    for (let i = 0; i < uniqueLines.length; i += CONCURRENCY) {
      const batch = uniqueLines.slice(i, i + CONCURRENCY);
      const results = await Promise.all(batch.map(checkProxy));
      for (const item of results) {
        if (item) working.push(item);
      }

      job.checked = Math.min(i + batch.length, uniqueLines.length);
      job.workingCount = working.length;

      if (job.checked - lastLogged >= LOG_EVERY || job.checked === job.total) {
        lastLogged = job.checked;
        console.log(`[JOB ${jobId}] Progress: ${job.checked}/${job.total} checked | ${job.workingCount} working`);
      }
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
