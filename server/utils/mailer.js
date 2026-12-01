const nodemailer = require('nodemailer');

let cachedTransporter = null;

function resolveSmtpService() {
  if (process.env.SMTP_SERVICE) return process.env.SMTP_SERVICE;
  if (!process.env.SMTP_HOST && (process.env.SMTP_USER || '').toLowerCase().endsWith('@gmail.com')) {
    return 'gmail';
  }
  return null;
}

function isMailerConfigured() {
  return Boolean(
    (process.env.SMTP_HOST || resolveSmtpService()) &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS
  );
}

function getTransporter() {
  if (cachedTransporter) return cachedTransporter;
  if (!isMailerConfigured()) return null;

  const service = resolveSmtpService();
  const transportConfig = service
    ? {
        service,
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
      }
    : {
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: process.env.SMTP_SECURE === 'true',
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
      };

  cachedTransporter = nodemailer.createTransport(transportConfig);
  return cachedTransporter;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseSender() {
  const raw = (process.env.MAIL_FROM || '').trim();
  const match = raw.match(/^(?:"?([^"<]+)"?\s*)?<([^>]+@[^>]+)>$/);
  if (match) {
    return {
      name: (match[1] || 'JKLU Shuttle').trim(),
      email: match[2].trim(),
    };
  }
  const email = raw.includes('@') ? raw : (process.env.SMTP_USER || '').trim();
  return { name: 'JKLU Shuttle', email };
}

async function sendViaBrevo({ to, subject, html, text }) {
  const sender = parseSender();
  if (!sender.email) {
    throw new Error('BREVO_API_KEY requires MAIL_FROM or SMTP_USER to contain a verified sender email');
  }

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'accept': 'application/json',
      'content-type': 'application/json',
      'api-key': process.env.BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender,
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || `Brevo HTTP ${res.status}`);
  }

  console.log(`[Mailer] Sent via Brevo "${subject}" to ${to} (${data.messageId || 'ok'})`);
  return { skipped: false, provider: 'brevo', messageId: data.messageId };
}

async function sendViaResend({ to, subject, html, text }) {
  const sender = parseSender();
  const from = sender.email ? `${sender.name} <${sender.email}>` : 'JKLU Shuttle <onboarding@resend.dev>';

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'authorization': `Bearer ${process.env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      html,
      text,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || `Resend HTTP ${res.status}`);
  }

  console.log(`[Mailer] Sent via Resend "${subject}" to ${to} (${data.id || 'ok'})`);
  return { skipped: false, provider: 'resend', messageId: data.id };
}

async function sendMailSafely({ to, subject, html, text }) {
  if (!to) return { skipped: true, reason: 'missing_recipient' };

  if (process.env.BREVO_API_KEY) {
    return sendViaBrevo({ to, subject, html, text });
  }

  if (process.env.RESEND_API_KEY) {
    return sendViaResend({ to, subject, html, text });
  }

  const transporter = getTransporter();
  if (!transporter) {
    console.log(`[Mailer] Email provider not configured; skipping "${subject}" to ${to}`);
    return { skipped: true, reason: 'smtp_not_configured' };
  }

  const info = await transporter.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to,
    subject,
    text,
    html,
  });

  console.log(`[Mailer] Sent "${subject}" to ${to} (${info.messageId})`);
  return { skipped: false, provider: 'smtp', messageId: info.messageId };
}

/**
 * Send a booking confirmation email to the passenger.
 */
exports.sendBookingConfirmationEmail = async ({
  to,
  passengerName,
  bookingCode,
  seatNumber,
  stop,
  date,
  slotTime,
  routeName,
}) => {
  const safeName = escapeHtml(passengerName || 'Student');
  const safeCode = escapeHtml(bookingCode || 'N/A');
  const safeRoute = escapeHtml(routeName || 'JKLU Shuttle');
  const safeDate = escapeHtml(date || '');
  const safeTime = escapeHtml(slotTime || '');
  const safeStop = escapeHtml(stop || '');
  const safeSeat = escapeHtml(seatNumber);

  return sendMailSafely({
    to,
    subject: `JKLU Shuttle Booking Confirmed (${bookingCode || 'Confirmed'})`,
    text:
      `Hi ${passengerName || 'Student'},\n\n` +
      `Your JKLU shuttle seat is confirmed.\n` +
      `Booking Code: ${bookingCode || 'N/A'}\n` +
      `Route: ${routeName || 'JKLU Shuttle'}\n` +
      `Date & Time: ${date} at ${slotTime}\n` +
      `Stop: ${stop}\n` +
      `Seat: #${seatNumber}\n`,
    html: `
      <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #1f2937;">
        <h2 style="color: #0f172a; margin-bottom: 8px;">JKLU Shuttle Seat Confirmed</h2>
        <p>Hi ${safeName}, your shuttle seat has been booked successfully.</p>
        <ul style="padding-left: 18px;">
          <li><strong>Booking Code:</strong> ${safeCode}</li>
          <li><strong>Route:</strong> ${safeRoute}</li>
          <li><strong>Date &amp; Time:</strong> ${safeDate} at ${safeTime}</li>
          <li><strong>Stop:</strong> ${safeStop}</li>
          <li><strong>Seat:</strong> #${safeSeat}</li>
        </ul>
      </div>
    `,
  });
};

/**
 * Send a shuttle cancellation email to an affected passenger.
 */
exports.sendCancellationEmail = async ({
  to,
  passengerName,
  bookingCode,
  seatNumber,
  date,
  slotTime,
  routeName,
  reason,
}) => {
  const safeName = escapeHtml(passengerName || 'Student');
  const safeCode = escapeHtml(bookingCode || 'N/A');
  const safeRoute = escapeHtml(routeName || 'JKLU Shuttle');
  const safeDate = escapeHtml(date || '');
  const safeTime = escapeHtml(slotTime || '');
  const safeSeat = escapeHtml(seatNumber);
  const safeReason = escapeHtml(reason || 'Cancelled by transport office');

  return sendMailSafely({
    to,
    subject: `JKLU Shuttle Cancelled (${date} at ${slotTime || ''})`,
    text:
      `Hi ${passengerName || 'Student'},\n\n` +
      `Your scheduled JKLU shuttle has been cancelled by the transport office.\n` +
      `Booking Code: ${bookingCode || 'N/A'}\n` +
      `Route: ${routeName || 'JKLU Shuttle'}\n` +
      `Date & Time: ${date} at ${slotTime}\n` +
      `Seat: #${seatNumber}\n` +
      `Reason: ${reason || 'Cancelled by transport office'}\n`,
    html: `
      <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #1f2937;">
        <h2 style="color: #b91c1c; margin-bottom: 8px;">JKLU Shuttle Cancelled</h2>
        <p>Hi ${safeName}, your scheduled shuttle has been cancelled by the transport office.</p>
        <ul style="padding-left: 18px;">
          <li><strong>Booking Code:</strong> ${safeCode}</li>
          <li><strong>Route:</strong> ${safeRoute}</li>
          <li><strong>Date &amp; Time:</strong> ${safeDate} at ${safeTime}</li>
          <li><strong>Seat:</strong> #${safeSeat}</li>
          <li><strong>Reason:</strong> ${safeReason}</li>
        </ul>
      </div>
    `,
  });
};
