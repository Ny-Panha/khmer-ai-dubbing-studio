const crypto = require('crypto');
const https = require('https');
const http = require('http');

const DEFAULT_BAKONG_API_URL = 'https://api-bakong.nbc.gov.kh/v1/check_transaction_by_md5';

function sha256Buffer(buffer) {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function md5Text(text) {
  return crypto.createHash('md5').update(String(text || ''), 'utf8').digest('hex');
}

function extractTransactionIdFromText(text) {
  if (!text) return null;
  const source = String(text);
  const patterns = [
    /(?:trx\.?\s*id|transaction\s*(?:id|hash|no|number)|trans\.?\s*id|ref(?:erence)?\s*(?:no|id)?)\s*[:#-]?\s*([A-Z0-9_-]{6,64})/i,
    /\b([A-F0-9]{16,64})\b/i
  ];
  for (const re of patterns) {
    const m = source.match(re);
    if (m && m[1]) {
      return m[1].trim().toUpperCase();
    }
  }
  return null;
}

function downloadUrlViaNodeHttp(fileUrl, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(fileUrl);
    const transport = parsed.protocol === 'http:' ? http : https;
    const req = transport.get(
      fileUrl,
      { family: 4, timeout: timeoutMs },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return downloadUrlViaNodeHttp(res.headers.location, timeoutMs).then(resolve, reject);
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} downloading Telegram file`));
        }
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Timeout (${timeoutMs}ms) downloading Telegram file`)));
    req.on('error', reject);
  });
}

function downloadViaBotStream(bot, fileId, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const stream = bot.getFileStream(fileId);
    const chunks = [];
    const timer = setTimeout(() => {
      if (typeof stream.destroy === 'function') stream.destroy();
      reject(new Error(`Timeout (${timeoutMs}ms) streaming Telegram file`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    stream.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function downloadTelegramPhotoBuffer({ bot, fileId, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  if (!bot || !fileId) return null;
  const fileUrl = await bot.getFileLink(fileId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const resp = await fetchImpl(fileUrl, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} fetching Telegram photo`);
    }
    const arrayBuf = await resp.arrayBuffer();
    return Buffer.from(arrayBuf);
  } catch (fetchErr) {
    // Fallback for Node undici IPv6 / socket reset ("fetch failed") on Render/Windows
    try {
      return await downloadUrlViaNodeHttp(fileUrl, timeoutMs);
    } catch (httpErr) {
      if (typeof bot.getFileStream === 'function') {
        return await downloadViaBotStream(bot, fileId, timeoutMs);
      }
      throw fetchErr || httpErr;
    }
  } finally {
    clearTimeout(timer);
  }
}

async function extractTransactionIdWithGemini({ buffer, mimeType = 'image/jpeg', apiKey = '', fetchImpl = fetch, timeoutMs = 6000 } = {}) {
  const key = String(apiKey || '').trim();
  if (!key || !buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const model = process.env.GEMINI_RECEIPT_MODEL || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: 'Extract ONLY the bank payment Transaction ID / Trx. ID / Reference No from this payment receipt image. Reply with JSON: {"transactionId": "<id or null>"}'
              },
              {
                inlineData: {
                  mimeType,
                  data: buffer.toString('base64')
                }
              }
            ]
          }
        ],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json'
        }
      })
    });

    if (!resp.ok) return null;
    const json = await resp.json();
    const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!rawText) return null;
    try {
      const parsed = JSON.parse(rawText);
      const candidate = parsed?.transactionId;
      if (candidate && String(candidate).toLowerCase() !== 'null') {
        return String(candidate).trim().replace(/\s+/g, '').toUpperCase();
      }
    } catch {
      return extractTransactionIdFromText(rawText);
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Format one EMVCo TLV element: 2-digit tag + 2-digit byte length + value.
function tlv(tag, value) {
  const str = String(value);
  const len = String(Buffer.byteLength(str, 'utf8')).padStart(2, '0');
  return `${tag}${len}${str}`;
}

function crc16Ccitt(payload) {
  let crc = 0xFFFF;
  const buf = Buffer.from(payload, 'utf8');
  for (const byte of buf) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xFFFF;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function buildBakongDynamicKhqr({
  bakongAccountId,
  merchantName = 'NY PANHA',
  merchantCity = 'Phnom Penh',
  amountUsd,
  billNumber,
  storeLabel = 'DragonTownVIP'
} = {}) {
  const accountId = String(bakongAccountId || '').trim();
  const amount = Number.parseFloat(String(amountUsd || '0'));
  if (!accountId || !Number.isFinite(amount) || amount <= 0) return null;

  const merchantInfo = tlv('00', accountId);
  const additionalData = [
    billNumber ? tlv('01', String(billNumber).slice(0, 25)) : '',
    storeLabel ? tlv('03', String(storeLabel).slice(0, 25)) : ''
  ].join('');

  const payloadWithoutCrc =
    tlv('00', '01') + // Payload format indicator
    tlv('01', '12') + // Dynamic QR (unique per billNumber/md5)
    tlv('29', merchantInfo) + // Bakong Individual Account
    tlv('52', '5999') +
    tlv('53', '840') + // USD
    tlv('54', amount.toFixed(2).replace(/\.?0+$/, (m) => (m === '.00' ? '' : m))) +
    tlv('58', 'KH') +
    tlv('59', String(merchantName).slice(0, 25)) +
    tlv('60', String(merchantCity).slice(0, 15)) +
    (additionalData ? tlv('62', additionalData) : '') +
    '6304';

  const qrString = payloadWithoutCrc + crc16Ccitt(payloadWithoutCrc);
  return {
    qrString,
    md5: md5Text(qrString)
  };
}

async function checkBakongTransactionByMd5({
  md5,
  token,
  apiUrl = DEFAULT_BAKONG_API_URL,
  fetchImpl = fetch,
  timeoutMs = 8000
} = {}) {
  const cleanToken = String(token || '').trim();
  const cleanMd5 = String(md5 || '').trim().toLowerCase();
  if (!cleanToken || !cleanMd5) {
    return { configured: false, paid: false, error: 'Missing Bakong token or md5' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const resp = await fetchImpl(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cleanToken}`
      },
      signal: controller.signal,
      body: JSON.stringify({ md5: cleanMd5 })
    });

    const json = await resp.json().catch(() => null);
    if (!resp.ok || !json) {
      return { configured: true, paid: false, status: resp.status, error: json?.responseMessage || `HTTP ${resp.status}` };
    }

    if (json.responseCode === 0 && json.data) {
      const transactionId = String(json.data.hash || json.data.externalRef || cleanMd5).trim().toUpperCase();
      return {
        configured: true,
        paid: true,
        transactionId,
        md5: cleanMd5,
        amount: json.data.amount,
        currency: json.data.currency,
        data: json.data
      };
    }

    return {
      configured: true,
      paid: false,
      responseCode: json.responseCode,
      message: json.responseMessage || 'Transaction not found yet'
    };
  } catch (err) {
    return { configured: true, paid: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

function verifyBakongPaidAmount({ paidAmount, paidCurrency, expectedUsd, khrPerUsd = 4000 } = {}) {
  const expected = Number.parseFloat(String(expectedUsd ?? '0').replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(expected) || expected <= 0) {
    return { valid: true, reason: null };
  }
  if (paidAmount === undefined || paidAmount === null || paidAmount === '') {
    return { valid: true, reason: null };
  }
  const amountNum = Number(paidAmount);
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    return { valid: false, reason: 'invalid_amount' };
  }
  const currency = String(paidCurrency || 'USD').trim().toUpperCase();
  if (currency === 'USD') {
    return amountNum >= expected - 0.01
      ? { valid: true, reason: null }
      : { valid: false, reason: 'underpaid_usd' };
  }
  if (currency === 'KHR') {
    const minKhr = expected * khrPerUsd * 0.97;
    return amountNum >= minKhr
      ? { valid: true, reason: null }
      : { valid: false, reason: 'underpaid_khr' };
  }
  return { valid: false, reason: 'unsupported_currency' };
}

module.exports = {
  DEFAULT_BAKONG_API_URL,
  sha256Buffer,
  md5Text,
  extractTransactionIdFromText,
  verifyBakongPaidAmount,
  downloadTelegramPhotoBuffer,
  extractTransactionIdWithGemini,
  crc16Ccitt,
  buildBakongDynamicKhqr,
  checkBakongTransactionByMd5
};
