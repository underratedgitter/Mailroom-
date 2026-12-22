import nodemailer from 'nodemailer';
import { createSesTransport } from '../ses.mjs';
import { resolveSmtpConfig, bulkFields } from '../mailer.mjs';
import { errMsg } from '../errors.mjs';
import { htmlToText } from './render.mjs';
import { attachmentsFor } from './inline-images.mjs';

/** @typedef {import('../core.mjs').SendResult} SendResult */
/** @typedef {import('../core.mjs').Mailer} Mailer */
/** @typedef {import('../mailer.mjs').SmtpConfig} SmtpConfig */

// ── SMTP ─────────────────────────────────────────────────────────────
// A server can take minutes to answer the end of DATA while it scans the
// message; a shorter limit abandons a message it is about to accept.
const SOCKET_TIMEOUT_MS = 120000;

/**
 * @param {{ code?: string, responseCode?: number }} err
 * @returns {boolean}
 */
const isConnectionLevel = (err) => err.responseCode === 421 || /^(ECONN\w*|ESOCKET|ETIMEDOUT|EAI_AGAIN|EPIPE)$/.test(err.code || '');

/**
 * @param {SmtpConfig} [cfg]
 * @param {{inlineAssets?: ReadonlyMap<string, {filename: string, content: Buffer}>}} [options]
 * @returns {Mailer}
 */
export function createMailer(cfg = resolveSmtpConfig(), { inlineAssets } = {}) {
  /** @type {import('nodemailer').Transporter | null} */
  let transport = null;

  function getTransport() {
    if (transport) return transport;
    if (cfg.provider === 'ses') {
      transport = nodemailer.createTransport(createSesTransport(cfg.ses));
      return transport;
    }
    transport = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      requireTLS: cfg.requireTLS,
      ...(cfg.user && cfg.pass ? { auth: { user: cfg.user, pass: cfg.pass } } : {}),
      tls: {
        minVersion: 'TLSv1.2',
        ...(process.env.SMTP_ALLOW_SELF_SIGNED === 'true' ? { rejectUnauthorized: false } : {}),
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: cfg.socketTimeout ?? SOCKET_TIMEOUT_MS,
      pool: true,
      maxConnections: 3,
    });
    // Tells send() the moment the message body starts to stream, which is when
    // the server can no longer be assumed not to have it.
    transport.use('stream', (mail, done) => {
      const dataWithHook = /** @type {{ onDataStart?: () => void }} */ (/** @type {unknown} */ (mail.data));
      const onDataStart = dataWithHook.onDataStart;
      if (typeof onDataStart === 'function') {
        const open = mail.message.createReadStream.bind(mail.message);
        mail.message.createReadStream = () => {
          const stream = open();
          stream.once('resume', onDataStart);
          return stream;
        };
      }
      done();
    });
    return transport;
  }

  async function verify() {
    try {
      await getTransport().verify();
      return { ok: true };
    } catch (err) {
      close();
      return { ok: false, error: errMsg(err) };
    }
  }

  /**
   * @param {{ to: string, name?: string, subject: string, html: string, assetsDir: string | null | undefined }} opts
   * @returns {Promise<SendResult>}
   */
  async function send({ to, name = '', subject, html, assetsDir }) {
    const attachments = inlineAssets
      ? [...new Set([...html.matchAll(/cid:([^"'\s>)]+)/g)].map((match) => match[1]))].flatMap((cid) => {
          const asset = inlineAssets.get(cid);
          return asset ? [{ ...asset, cid }] : [];
        })
      : attachmentsFor(html, assetsDir);
    let dataStarted = false;
    try {
      /** @type {import('nodemailer').SendMailOptions & { onDataStart?: () => void }} */
      const mailOptions = {
        from: cfg.from,
        to: name ? { name, address: to } : to,
        subject,
        html,
        text: htmlToText(html),
        attachments,
        ...bulkFields(cfg, to),
        onDataStart: () => { dataStarted = true; },
      };
      const info = await getTransport().sendMail(mailOptions);
      return { success: true, messageId: info.messageId, inline: attachments.length };
    } catch (err) {
      const fields = smtpErrFields(err);
      // A dead link gets a fresh pool on the next attempt (the old one is closed,
      // not leaked); a refusal of one recipient says nothing about the pool.
      if (isConnectionLevel(fields)) close();
      // Without a reply after the body went out (timeout, dropped link) the
      // server may well have accepted the message: the outcome is unknown.
      const uncertain = dataStarted && !Number.isInteger(fields.responseCode);
      return { success: false, ...fields, uncertain };
    }
  }

  function close() {
    try { transport?.close?.(); } catch { /* already gone */ }
    transport = null;
  }

  return { cfg, getTransport, verify, send, close };
}

/**
 * @param {unknown} err
 * @returns {{ error: string, code?: string, command?: string, response?: string, responseCode?: number }}
 */
function smtpErrFields(err) {
  const obj = err && typeof err === 'object' ? /** @type {Record<string, unknown>} */ (err) : {};
  return {
    error: errMsg(err),
    code: typeof obj.code === 'string' ? obj.code : undefined,
    command: typeof obj.command === 'string' ? obj.command : undefined,
    response: typeof obj.response === 'string' ? obj.response : undefined,
    responseCode: typeof obj.responseCode === 'number' ? obj.responseCode : undefined,
  };
}
