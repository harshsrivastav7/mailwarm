# MailWarm — Bulk Email Sending Application

## Quick Start
```bash
npm install
npm start
# Open http://localhost:3000
```

## Features
- Multiple sender accounts (Gmail, Outlook, Zoho, Hostinger, Yahoo, Custom SMTP)
- Rich text editor with inline images and file attachments
- Spam word detector in subject line
- 5-phase warm-up system (5→10→30→60→100 emails/day)
- Round-robin distribution across sender accounts
- Scheduled sending with live countdown timer
- Background job queue with polling (no SSE/streaming timeouts)
- Outbox with per-email status tracking
- Recipients manager with CSV import
- Activity log

## Security
Passwords stored in sessionStorage only — cleared on tab close, never persisted.

## Gmail App Password
Go to Google Account → Security → 2-Step Verification → App Passwords
Generate a 16-character password and use it instead of your Gmail password.

## VPS Deployment (PM2)
```bash
npm install -g pm2
pm2 start server.js --name mailwarm
pm2 save && pm2 startup
```

## Environment
PORT=3000 (default)
