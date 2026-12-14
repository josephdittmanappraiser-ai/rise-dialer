// Email for invoices and guest cards (any SMTP account, e.g. Google Workspace with an app password).
const config = require('./config');

const env = process.env;
const smtp = () => ({
  host: env.SMTP_HOST || '',
  port: Number(env.SMTP_PORT || 465),
  user: env.SMTP_USER || '',
  pass: env.SMTP_PASS || '',
  from: env.MAIL_FROM || env.SMTP_USER || '',
  bcc: env.MAIL_BCC || '',
});
const isConfigured = () => { const s = smtp(); return Boolean(s.host && s.user && s.pass && s.from); };

let transport = null;
// Tests replace this.
let sendImpl = async (msg) => {
  const s = smtp();
  if (!transport) {
    const nodemailer = require('nodemailer');
    transport = nodemailer.createTransport({ host: s.host, port: s.port, secure: s.port === 465, auth: { user: s.user, pass: s.pass } });
  }
  return transport.sendMail(msg);
};

async function send({ to, cc, subject, html, text, replyTo }) {
  if (!isConfigured()) throw new Error('Email isn’t set up yet (SMTP_HOST, SMTP_USER, SMTP_PASS, MAIL_FROM in Railway).');
  const s = smtp();
  return sendImpl({ from: s.from, to, cc: cc || undefined, bcc: s.bcc || undefined, subject, html, text, replyTo: replyTo || undefined });
}

module.exports = { isConfigured, send, _setSender: (fn) => { sendImpl = fn; }, from: () => smtp().from, businessName: config.businessName };
