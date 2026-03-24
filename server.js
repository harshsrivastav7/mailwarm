const express = require('express');
const nodemailer = require('nodemailer');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// In-memory stores
const jobs = new Map();
const activityLog = [];

function addActivity(type, message, details = {}) {
  activityLog.unshift({ id: uuidv4(), type, message, details, timestamp: new Date().toISOString() });
  if (activityLog.length > 500) activityLog.pop();
}

function friendlySmtpError(err) {
  const msg = (err.message || '').toLowerCase();
  if (msg.includes('invalid login') || msg.includes('authentication') || msg.includes('535') || msg.includes('534') || msg.includes('username and password')) return 'Authentication failed — check your email and app password.';
  if (msg.includes('connect') || msg.includes('econnrefused') || msg.includes('etimedout')) return 'Could not connect to SMTP server — check host/port settings.';
  if (msg.includes('rate') || msg.includes('too many') || msg.includes('quota')) return 'Rate limit exceeded — slow down or use a different account.';
  if (msg.includes('certificate') || msg.includes('self signed')) return 'TLS certificate error — try disabling TLS verification.';
  return err.message || 'Unknown SMTP error.';
}

function buildTransporter(account) {
  return nodemailer.createTransport({
    host: account.host,
    port: parseInt(account.port),
    secure: parseInt(account.port) === 465,
    auth: { user: account.email, pass: account.password },
    tls: { rejectUnauthorized: false },
    connectionTimeout: 15000,
    greetingTimeout: 10000,
    socketTimeout: 20000
  });
}

function wrapHtml(html) {
  if (html.toLowerCase().includes('<!doctype')) return html;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:sans-serif;line-height:1.6;color:#333;max-width:680px;margin:0 auto;padding:20px">${html}</body></html>`;
}

function parseAttachment(att) {
  try {
    const { name, type, data } = att;
    if (!data || !data.includes(',')) return null;
    const commaIdx = data.indexOf(',');
    const mimeMatch = data.substring(0, commaIdx).match(/data:([^;]+);base64/);
    const mime = mimeMatch ? mimeMatch[1] : (type || 'application/octet-stream');
    const buf = Buffer.from(data.substring(commaIdx + 1), 'base64');
    if (!buf || buf.length === 0) return null;
    return { filename: name, content: buf, contentType: mime };
  } catch (e) { return null; }
}

function jitterDelay(baseMs) {
  const jitter = baseMs * 0.3;
  return Math.max(500, baseMs + (Math.random() * jitter * 2 - jitter));
}

// Test SMTP
app.post('/api/test-connection', async (req, res) => {
  const { account } = req.body;
  if (!account?.password) return res.json({ success: false, error: 'Missing credentials.' });
  try {
    const t = buildTransporter(account);
    await t.verify();
    t.close();
    addActivity('success', `SMTP verified for ${account.email}`);
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, error: friendlySmtpError(err) });
  }
});

// Start batch job
app.post('/api/send-batch', (req, res) => {
  const { campaign, accounts, recipients, delay = 3000 } = req.body;
  if (!accounts?.length) return res.status(400).json({ error: 'No sender accounts provided.' });
  for (const acc of accounts) {
    if (!acc.password) return res.status(400).json({ error: `Password missing for ${acc.email}. Re-enter it before sending.` });
  }
  if (!recipients?.length) return res.status(400).json({ error: 'No recipients provided.' });

  const jobId = uuidv4();
  const emails = recipients.map((r, i) => ({
    id: uuidv4(),
    recipient: typeof r === 'string' ? r : r.email,
    account: accounts[i % accounts.length].email,
    status: 'queued',
    timestamp: null,
    error: null
  }));

  const job = {
    id: jobId,
    status: 'running',
    campaign: campaign.subject || '(no subject)',
    total: emails.length,
    sent: 0,
    failed: 0,
    emails,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    cancelled: false
  };

  jobs.set(jobId, job);
  addActivity('info', `Campaign started: "${job.campaign}"`, { recipients: job.total });
  res.json({ jobId });

  // Background job
  (async () => {
    const attachments = (campaign.attachments || []).map(parseAttachment).filter(Boolean);
    for (let i = 0; i < emails.length; i++) {
      if (job.cancelled) break;
      const emailEntry = emails[i];
      const account = accounts[i % accounts.length];
      emailEntry.status = 'sending';
      console.log(`[Job ${jobId}] ${i + 1}/${emails.length} → ${emailEntry.recipient} via ${account.email}`);
      try {
        const transporter = buildTransporter(account);
        const mailOptions = {
          from: `"${account.name || account.email}" <${account.email}>`,
          to: emailEntry.recipient,
          subject: campaign.subject || '(no subject)',
          html: wrapHtml(campaign.html || ''),
          text: campaign.text || ''
        };
        if (attachments.length > 0) mailOptions.attachments = attachments;
        await transporter.sendMail(mailOptions);
        transporter.close();
        emailEntry.status = 'sent';
        emailEntry.timestamp = new Date().toISOString();
        job.sent++;
        addActivity('success', `Sent to ${emailEntry.recipient}`, { account: account.email });
      } catch (err) {
        emailEntry.status = 'failed';
        emailEntry.error = friendlySmtpError(err);
        emailEntry.timestamp = new Date().toISOString();
        job.failed++;
        console.error(`[Job ${jobId}] ✗ ${emailEntry.recipient}:`, err.message);
        addActivity('error', `Failed: ${emailEntry.recipient} — ${emailEntry.error}`);
      }
      if (i < emails.length - 1 && !job.cancelled) {
        await new Promise(r => setTimeout(r, jitterDelay(delay)));
      }
    }
    job.status = job.cancelled ? 'cancelled' : 'completed';
    job.finishedAt = new Date().toISOString();
    addActivity(job.failed > 0 ? 'warning' : 'success', `Campaign "${job.campaign}" completed`, { sent: job.sent, failed: job.failed });
  })();
});

app.get('/api/job/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  res.json(job);
});

app.post('/api/job/:id/cancel', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  job.cancelled = true;
  addActivity('warning', `Campaign "${job.campaign}" cancelled`);
  res.json({ success: true });
});

app.get('/api/jobs', (req, res) => {
  res.json(Array.from(jobs.values()).sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt)));
});

app.get('/api/activity', (req, res) => res.json(activityLog));

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`\n🚀 MailWarm running at http://localhost:${PORT}\n`));
