import { createHash, timingSafeEqual } from 'crypto';
import { blocked, count } from './_limit.js';

// Password for the Email Distribution Suite.
// Set APP_PASSWORD in Vercel (Settings > Environment Variables) to override it.
const APP_PASSWORD = process.env.APP_PASSWORD; // required: no fallback

function passwordMatches(supplied) {
  if (typeof supplied !== 'string' || !supplied || !APP_PASSWORD) return false;
  const a = createHash('sha256').update(supplied).digest();
  const b = createHash('sha256').update(APP_PASSWORD).digest();
  return timingSafeEqual(a, b);
}

const DEFAULT_LOGO = 'https://www.getlinked.co.za/link-mark.png';
const BLOB_HOST_SUFFIX = '.public.blob.vercel-storage.com';

// Attachment limits (keep in sync with the front end).
// Vercel caps request bodies at ~4.5 MB and base64 adds ~33%, so stay small.
const MAX_ATTACHMENT_COUNT = 5;
const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
const MAX_ATTACHMENTS_TOTAL_BYTES = 3 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'txt', 'csv', 'rtf', 'png', 'jpg', 'jpeg', 'zip'
]);

// Only accept HTTPS images that came from our own upload storage
function validateImageUrl(value) {
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      !parsed.hostname.endsWith(BLOB_HOST_SUFFIX)) {
    throw new Error('Invalid image URL');
  }
  return parsed.href;
}

// Validates attachments and returns Brevo's format
function validateAttachments(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error('Attachments are invalid.');
  if (input.length > MAX_ATTACHMENT_COUNT) {
    throw new Error(`A maximum of ${MAX_ATTACHMENT_COUNT} attachments is allowed.`);
  }

  let total = 0;
  return input.map(item => {
    if (!item || typeof item.filename !== 'string' || typeof item.content !== 'string') {
      throw new Error('An attachment is invalid.');
    }

    const name = item.filename.split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '').trim();
    const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';

    if (!name || name.length > 150 || !ALLOWED_EXTENSIONS.has(ext)) {
      throw new Error(`"${name || 'File'}" is not an allowed attachment type.`);
    }

    const content = item.content.replace(/\s/g, '');
    if (!content || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) {
      throw new Error(`"${name}" could not be read. Please attach it again.`);
    }

    const bytes = Buffer.from(content, 'base64').length;
    if (bytes === 0 || bytes > MAX_ATTACHMENT_BYTES) {
      throw new Error(`"${name}" is empty or larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
    }

    total += bytes;
    if (total > MAX_ATTACHMENTS_TOTAL_BYTES) {
      throw new Error(`Attachments exceed the ${MAX_ATTACHMENTS_TOTAL_BYTES / 1024 / 1024} MB total limit.`);
    }

    return { name, content };
  });
}

export default async function handler(req, res) {
  if (blocked(req, 'pw', 10)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  if (!passwordMatches(req.headers['x-app-password'])) {
    count(req, 'pw');
    return res.status(401).json({ error: 'Unauthorized: Invalid password' });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  // Used by the login screen to check the password
  if (req.body && req.body.action === 'verify') {
    return res.status(200).json({ ok: true });
  }

  const { subject, body, contentHtml, signatureUrl, logoUrl, recipients, attachments } = req.body || {};

  if (!process.env.BREVO_API_KEY || !process.env.SENDER_EMAIL || !process.env.SENDER_NAME) {
    return res.status(500).json({ error: 'Email server configuration is incomplete.' });
  }

  if (typeof subject !== 'string' || typeof body !== 'string' ||
      !subject.trim() || (!body.trim() && !(typeof contentHtml === 'string' && contentHtml.trim()))) {
    return res.status(400).json({ error: 'Subject and message are required.' });
  }

  if (subject.length > 180 || body.length > 30000 || (typeof contentHtml === 'string' && contentHtml.length > 60000)) {
    return res.status(400).json({ error: 'Subject or message exceeds the allowed length.' });
  }

  if (!Array.isArray(recipients) || recipients.length === 0 || recipients.length > 200) {
    return res.status(400).json({ error: 'Provide between 1 and 200 recipients per batch.' });
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const normalisedRecipients = recipients.map(item => {
    if (typeof item === 'string') return { email: item.trim().toLowerCase(), first_name: '' };
    if (!item || typeof item.email !== 'string') return { email: '', first_name: '' };
    return {
      email: item.email.trim().toLowerCase(),
      first_name: typeof item.first_name === 'string' ? item.first_name.trim().slice(0, 100) : ''
    };
  });
  const cleanRecipients = [...new Map(normalisedRecipients.map(item => [item.email, item])).values()];

  if (cleanRecipients.length !== recipients.length ||
      cleanRecipients.some(item => !emailRegex.test(item.email))) {
    return res.status(400).json({
      error: 'The recipient list contains invalid or duplicate addresses.'
    });
  }

  let safeSignature = '';
  let safeLogo = DEFAULT_LOGO;
  try {
    if (signatureUrl) safeSignature = validateImageUrl(signatureUrl);
    if (logoUrl) safeLogo = validateImageUrl(logoUrl);
  } catch {
    return res.status(400).json({ error: 'Logo or signature image is invalid. Please upload it again.' });
  }

  let safeAttachments = [];
  try {
    safeAttachments = validateAttachments(attachments);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
  }

  function personalise(value, firstName, html = false) {
    const name = html ? escapeHTML(firstName || '') : (firstName || '');
    return String(value || '').replace(/\{\{\s*(?:first_name|firstName|contact\.FIRSTNAME)\s*\}\}/gi, name);
  }

  function sanitizeEmailHTML(input) {
    if (typeof input !== 'string') return '';

    let html = input.replace(/<!--[^]*?-->/g, '')
      .replace(/<(script|style|iframe|object|embed|svg|math|form|input|button)[^>]*>[^]*?<\/\1\s*>/gi, '')
      .replace(/<(script|style|iframe|object|embed|svg|math|form|input|button)\b[^>]*\/?>/gi, '');

    const tags = new Set([
      'p','br','strong','b','em','i','u','ul','ol','li',
      'div','span','h2','h3','a','img',
      'table','tbody','thead','tr','td','th'
    ]);

    const attrsAllowed = new Set([
      'href','src','alt','title','width','height','align','valign',
      'colspan','rowspan','border','cellpadding','cellspacing',
      'role','target'
    ]);

    const voidTags = new Set(['br','img']);

    return html.replace(/<\/?([a-zA-Z0-9]+)\b([^>]*)>/g, (whole, rawTag, rawAttrs) => {
      const tag = rawTag.toLowerCase();

      if (!tags.has(tag)) return '';
      if (whole.startsWith('</')) return voidTags.has(tag) ? '' : `</${tag}>`;

      let attrs = '';

      rawAttrs.replace(/([a-zA-Z_:][a-zA-Z0-9:._-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g,
        (m, rn, q, dv, sv, bv) => {
          const name = rn.toLowerCase();
          // Decode first, so links containing & are not escaped twice
          const value = (dv ?? sv ?? bv ?? '').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

          if (name === 'style') {
            const safe = new Set([
              'color','background-color','font-family','font-size','line-height',
              'margin','margin-top','margin-bottom','padding','padding-top',
              'padding-bottom','text-align','vertical-align','width','max-width',
              'height','display','border','border-collapse','text-decoration',
              'table-layout','border-radius','letter-spacing','font-weight'
            ]);

            const decl = value.split(';').map(part => {
              const i = part.indexOf(':');
              if (i < 1) return '';

              const prop = part.slice(0, i).trim().toLowerCase();
              const val = part.slice(i + 1).trim();

              if (!safe.has(prop) || !val ||
                  /url\s*\(|expression|javascript:|[<>]/i.test(val) ||
                  !/^[a-zA-Z0-9#(),.%\s"'!-]+$/.test(val)) {
                return '';
              }

              return `${prop}:${val}`;
            }).filter(Boolean);

            if (decl.length) attrs += ` style="${escapeHTML(decl.join(';'))}"`;
            return m;
          }

          if (!attrsAllowed.has(name)) return m;

          if (name === 'src') {
            try {
              const u = new URL(value);
              if (u.protocol !== 'https:' || u.username || u.password ||
                  !u.hostname.endsWith(BLOB_HOST_SUFFIX)) return m;
            } catch {
              return m;
            }
          }

          if (name === 'href') {
            try {
              const u = new URL(value);
              if (!['https:', 'mailto:'].includes(u.protocol) ||
                  u.username || u.password) return m;
            } catch {
              return m;
            }
          }

          if (name === 'target' && value !== '_blank') return m;

          attrs += ` ${name}="${escapeHTML(value)}"`;
          return m;
        });

      return `<${tag}${attrs}>`;
    });
  }

  const safeSubject = escapeHTML(subject.trim());

  const paragraphs = escapeHTML(body.trim())
    .split(/\n{2,}/)
    .map(paragraph => `
      <p style="margin:0 0 18px;line-height:1.9;color:#49433d;font-size:15px;">
        ${paragraph.replace(/\n/g, '<br>')}
      </p>
    `).join('');

  const signature = safeSignature ? `
    <img src="${escapeHTML(safeSignature)}" alt="Signature"
      style="display:block;max-width:240px;max-height:110px;height:auto;margin-top:22px;">
  ` : '';

  const logo = escapeHTML(safeLogo);
  const richMessage = typeof contentHtml === 'string' && contentHtml.trim()
    ? sanitizeEmailHTML(contentHtml)
    : '';

  const messageContent = richMessage || paragraphs;

  const htmlContent = `
  <!DOCTYPE html>
  <html>
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
  </head>
  <body style="margin:0;padding:0;background:#f8f6f1;font-family:Arial,sans-serif;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0"
      style="background:#f8f6f1;padding:35px 12px;">
      <tr><td align="center">
        <table width="600" cellpadding="0" cellspacing="0" border="0"
          style="max-width:600px;width:100%;background:#ffffff;">

          <tr>
            <td align="center" style="background:#7b1c1c;padding:22px 25px 24px;">
              <img src="${logo}" width="66" height="66" alt="LINK"
                style="display:block;width:66px;height:66px;max-width:66px;border:0;margin:0 auto 15px;">
              <div style="height:1px;line-height:1px;background:#b99a55;width:52px;margin:0 auto 13px;">&nbsp;</div>
              <div style="font-size:9px;letter-spacing:3px;color:#e7d8b6;">
                CONNECTION • OPPORTUNITY • GROWTH
              </div>
            </td>
          </tr>

          <tr><td style="padding:38px 35px 12px;">
            <div style="width:42px;height:2px;background:#b99a55;"></div>
            <h1 style="font-family:Georgia,serif;font-weight:normal;font-size:25px;
              line-height:1.4;color:#7b1c1c;margin:25px 0;">${safeSubject}</h1>
          </td></tr>

          <tr><td style="padding:0 35px 35px;">
            ${messageContent}
            ${signature}
          </td></tr>

          <tr>
            <td style="padding:25px 30px;background:#f8f6f1;border-top:1px solid #e9e4dc;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td valign="top" style="font-size:11px;color:#756e65;line-height:1.9;">
                    <div style="font-family:Georgia,serif;font-size:17px;letter-spacing:3px;
                      color:#7b1c1c;margin-bottom:8px;">LINK</div>
                    <strong style="font-weight:normal;color:#7b1c1c;">SECURE. SAFE. SWIFT.</strong><br>
                    <a href="mailto:office@getlinked.co.za" style="color:#7b1c1c;text-decoration:none;">
                      office@getlinked.co.za</a><br>
                    <a href="https://www.getlinked.co.za" style="color:#7b1c1c;text-decoration:none;">
                      www.getlinked.co.za</a><br>
                    +27 74 571 8332
                  </td>
                  <td width="88" align="right" valign="middle" style="padding-left:12px;">
                    <img src="${logo}" width="62" height="62" alt="LINK mark"
                      style="display:block;width:62px;height:62px;max-width:62px;border:0;margin-left:auto;">
                  </td>
                </tr>
                <tr>
                  <td colspan="2" style="font-size:9px;color:#aaa197;letter-spacing:1px;padding-top:17px;">
                    CONNECT. GROW. MOVE FORWARD.
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td align="center" style="padding:18px 30px 22px;background:#ffffff;border-top:1px solid #e9e4dc;">
              <p style="margin:0;font-size:10px;line-height:1.7;color:#1a9a9a;text-align:center;">
                You are receiving this email because you have previously engaged with LINK, expressed interest in our services, or may benefit from being part of the LINK ecosystem.<br>
                If you would prefer not to receive further communication from us, please let us know.
              </p>
            </td>
          </tr>
        </table>
      </td></tr>
    </table>
  </body>
  </html>`;

  const results = [];

  for (const recipient of cleanRecipients) {
    const email = recipient.email;
    try {
      const firstName = recipient.first_name || '';
      const recipientHtml = personalise(htmlContent, firstName, true);
      const recipientSubject = personalise(subject.trim(), firstName);
      const recipientText = personalise(body.trim(), firstName);
      const payload = {
        sender: {
          email: process.env.SENDER_EMAIL,
          name: process.env.SENDER_NAME
        },
        to: [{ email }],
        subject: recipientSubject,
        htmlContent: recipientHtml,
        textContent: recipientText + '\n\nYou are receiving this email because you have previously engaged with LINK, expressed interest in our services, or may benefit from being part of the LINK ecosystem.\nIf you would prefer not to receive further communication from us, please let us know.',
        tags: ['LINK-Email-Distribution']
      };

      if (safeAttachments.length) payload.attachment = safeAttachments;

      const response = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'accept': 'application/json',
          'content-type': 'application/json',
          'api-key': process.env.BREVO_API_KEY
        },
        body: JSON.stringify(payload)
      });

      const data = await response.json().catch(() => ({}));

      if (response.ok) {
        results.push({
          email,
          status: 'sent',
          messageId: data.messageId || null
        });
      } else {
        results.push({
          email,
          status: 'failed',
          error: data.message || data.code || 'Brevo rejected the email.'
        });
      }
    } catch (error) {
      results.push({
        email,
        status: 'failed',
        error: error.message
      });
    }
  }

  // Always send one copy of the email to the founder
  const COPY_TO = 'founder@getlinked.co.za';
  let copySent = false;
  try {
    const copyPayload = {
      sender: {
        email: process.env.SENDER_EMAIL,
        name: process.env.SENDER_NAME
      },
      to: [{ email: COPY_TO }],
      subject: '[Copy] ' + personalise(subject.trim(), ''),
      htmlContent: personalise(htmlContent, '', true),
      textContent: personalise(body.trim(), ''),
      tags: ['LINK-Email-Distribution', 'Founder-Copy']
    };
    if (safeAttachments.length) copyPayload.attachment = safeAttachments;

    const copyResponse = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'content-type': 'application/json',
        'api-key': process.env.BREVO_API_KEY
      },
      body: JSON.stringify(copyPayload)
    });
    copySent = copyResponse.ok;
  } catch {
    copySent = false;
  }

  const successful = results.filter(result => result.status === 'sent').length;

  return res.status(200).json({
    total: results.length,
    successful,
    failed: results.length - successful,
    copySent,
    results
  });
}
