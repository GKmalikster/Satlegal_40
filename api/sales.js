/**
 * POST /api/sales              — record a sale/signup event (fire-and-forget from index.html)
 * GET  /api/sales              — list sales (admin auth required)
 *
 * Payment routes (PayU integration):
 * POST /api/payment/create              — initiate payment → returns PayU form params + hash
 * POST /api/payment/callback/success    — PayU success callback (hash verified, status updated)
 * POST /api/payment/callback/failure    — PayU failure callback
 * GET  /api/payment/status              — check status of an order (?orderId=...)
 *
 * Required Vercel env vars:
 *   PAYU_KEY   — Merchant Key from PayU dashboard
 *   PAYU_SALT  — Merchant Salt from PayU dashboard
 *   PAYU_MODE  — 'test' | 'live'  (default: 'live')
 */

const crypto   = require('crypto');
const mongoose = require('mongoose');
const { connectDB, isAdmin, verifyToken, getModels } = require('./_db');

const Sale = (() => {
  if (mongoose.models.Sale) return mongoose.models.Sale;
  return mongoose.model('Sale', new mongoose.Schema({
    id:        { type: String, index: true },
    name:      String,
    email:     { type: String, index: true },
    phone:     String,
    plan:      { type: String, default: 'report' },
    amt:       { type: Number, default: 0 },
    status:    { type: String, default: 'signup_completed' },
    laws:      [String],
    payu_txnid:   String,
    payu_mihpayid: String,
    ts:        { type: Date, default: Date.now, index: true }
  }));
})();

// ── PayU helpers ──────────────────────────────────────────────────────────────

function payuEndpoint() {
  return (process.env.PAYU_MODE || 'live') === 'test'
    ? 'https://test.payu.in/_payment'
    : 'https://secure.payu.in/_payment';
}

/**
 * Forward hash — sent with payment initiation
 * sha512( key|txnid|amount|productinfo|firstname|email|udf1|udf2|udf3|udf4|udf5||||||SALT )
 */
function payuHash(params, salt) {
  const { key, txnid, amount, productinfo, firstname, email,
          udf1='', udf2='', udf3='', udf4='', udf5='' } = params;
  const str = `${key}|${txnid}|${amount}|${productinfo}|${firstname}|${email}|${udf1}|${udf2}|${udf3}|${udf4}|${udf5}||||||${salt}`;
  return crypto.createHash('sha512').update(str).digest('hex');
}

/**
 * Reverse hash — used to verify PayU's callback
 * sha512( SALT|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key )
 */
function payuVerifyHash(params, salt) {
  const { key, txnid, amount, productinfo, firstname, email, status,
          udf1='', udf2='', udf3='', udf4='', udf5='' } = params;
  const str = `${salt}|${status}||||||${udf5}|${udf4}|${udf3}|${udf2}|${udf1}|${email}|${firstname}|${productinfo}|${amount}|${txnid}|${key}`;
  return crypto.createHash('sha512').update(str).digest('hex');
}

// ── Order ID generator ────────────────────────────────────────────────────────
function genOrderId(type) {
  const prefix = type === 'consultation' ? 'SL-CON' : 'SL-RPT';
  const rand = Math.random().toString(36).slice(2, 7).toUpperCase();
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${rand}`;
}

// ── Base URL for callbacks ────────────────────────────────────────────────────
function baseUrl(req) {
  // Prefer the canonical domain; fall back to request host
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'satlegal.in';
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  return `${proto}://${host}`;
}

module.exports = async function handler(req, res) {
  const ALLOWED = ['https://satlegal.in','https://www.satlegal.in','https://satlegal-40.vercel.app'];
  const origin = req.headers['origin'] || '';
  res.setHeader('Access-Control-Allow-Origin', ALLOWED.includes(origin) ? origin : '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const reqPath = (req.url || '').split('?')[0].replace(/\/$/, '');

  // ── POST /api/payment/create — generate PayU form params ───────────────────
  if (reqPath === '/api/payment/create') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    try {
      const PAYU_KEY  = process.env.PAYU_KEY;
      const PAYU_SALT = process.env.PAYU_SALT;
      if (!PAYU_KEY || !PAYU_SALT) {
        console.error('[payment/create] PAYU_KEY or PAYU_SALT not configured');
        return res.status(503).json({ success: false, message: 'Payment gateway not configured. Please contact support.' });
      }

      await connectDB();
      const { Payment } = getModels();
      const body = req.body || {};
      const { type, inquiryId, lawyerId, lawsSelected, name, email, phone } = body;

      const PRICES = { report: 499, consultation: 2499 };
      if (!['report','consultation'].includes(type)) {
        return res.status(400).json({ success: false, message: 'Invalid payment type' });
      }

      // Resolve logged-in user
      const auth = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
      const decoded = auth ? verifyToken(auth) : null;
      let userId = null, userEmail = email || '', userName = name || '', userPhone = phone || '';

      if (decoded) {
        const { User } = getModels();
        const u = await User.findOne({ email: decoded.email }).select('_id name email phone').lean();
        if (u) { userId = u._id; userEmail = u.email; userName = u.name; userPhone = u.phone || phone || ''; }
      }

      if (!userEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(userEmail)) {
        return res.status(400).json({ success: false, message: 'A valid email address is required to initiate payment.' });
      }

      const orderId   = genOrderId(type);
      const amount    = PRICES[type];
      const amountStr = amount.toFixed(2); // PayU requires 2 decimal places

      const firstName  = (userName || userEmail.split('@')[0]).split(' ')[0].replace(/[^a-zA-Z0-9 ]/g, '').slice(0, 50) || 'User';
      const productinfo = type === 'consultation' ? 'SatLegal Expert Consultation' : 'SatLegal Legal Report';

      const base = baseUrl(req);
      const payuParams = {
        key:         PAYU_KEY,
        txnid:       orderId,
        amount:      amountStr,
        productinfo,
        firstname:   firstName,
        email:       userEmail,
        phone:       (userPhone || '9999999999').replace(/\D/g, '').slice(0, 10).padStart(10, '9'),
        surl:        `${base}/api/payment/callback/success`,
        furl:        `${base}/api/payment/callback/failure`,
        udf1:        type,          // store type in udf1 for callback recovery
        udf2:        inquiryId || '',
      };
      payuParams.hash = payuHash(payuParams, PAYU_SALT);
      payuParams.action = payuEndpoint();

      // Create pending Payment record
      await Payment.create({
        orderId, userId, userEmail, userName, userPhone: payuParams.phone,
        amount, type,
        inquiryId: inquiryId || null,
        lawyerId:  lawyerId  || null,
        lawsSelected: Array.isArray(lawsSelected) ? lawsSelected.slice(0, 10) : [],
        status: 'pending',
        metadata: { payuKey: PAYU_KEY, productinfo, firstName }
      });

      console.log('[payment/create] orderId=%s type=%s amount=%s', orderId, type, amountStr);

      return res.status(201).json({ success: true, payuParams, orderId, amount, type });
    } catch (err) {
      console.error('[payment/create]', err.message);
      return res.status(500).json({ success: false, message: 'Could not initiate payment. Please try again.' });
    }
  }

  // ── POST /api/payment/callback/success — PayU posts here on success ─────────
  if (reqPath === '/api/payment/callback/success') {
    if (req.method !== 'POST') return res.status(405).end();
    try {
      const PAYU_SALT = process.env.PAYU_SALT;
      const PAYU_KEY  = process.env.PAYU_KEY;
      const p = req.body || {};

      const { txnid, mihpayid, amount, productinfo, firstname, email,
              status, hash: receivedHash, udf1 = '', udf2 = '' } = p;

      const base = baseUrl(req);

      // Verify hash to prevent spoofing
      if (!PAYU_SALT || !PAYU_KEY) {
        console.error('[payment/callback/success] PAYU_SALT/KEY not configured');
        return res.redirect(302, `${base}/payment/failure.html?reason=config`);
      }

      const expectedHash = payuVerifyHash({ key: PAYU_KEY, txnid, amount, productinfo, firstname, email, status, udf1, udf2 }, PAYU_SALT);
      if (expectedHash !== receivedHash) {
        console.error('[payment/callback/success] HASH MISMATCH txnid=%s', txnid);
        return res.redirect(302, `${base}/payment/failure.html?reason=invalid`);
      }

      if (status !== 'success') {
        // PayU sends "failure" to surl sometimes too — route correctly
        await connectDB();
        const { Payment } = getModels();
        await Payment.findOneAndUpdate({ orderId: txnid }, { status: 'rejected', metadata: { ...p } });
        return res.redirect(302, `${base}/payment/failure.html?orderId=${encodeURIComponent(txnid)}&status=${encodeURIComponent(status || 'failed')}`);
      }

      await connectDB();
      const { Payment } = getModels();
      const updated = await Payment.findOneAndUpdate(
        { orderId: txnid },
        {
          status: 'verified',
          verifiedAt: new Date(),
          metadata: { mihpayid, payuStatus: status, amount, email, ...p }
        },
        { new: true }
      );

      if (!updated) {
        console.error('[payment/callback/success] orderId not found in DB: %s', txnid);
        // Still redirect to success — payment was real
        return res.redirect(302, `${base}/payment/success.html?orderId=${encodeURIComponent(txnid)}&mihpayid=${encodeURIComponent(mihpayid || '')}&amount=${encodeURIComponent(amount || '')}&type=${encodeURIComponent(udf1 || 'report')}`);
      }

      // Send confirmation email to user (awaited)
      const _rk = process.env.RESEND_API_KEY;
      if (_rk && email) {
        const typeName = updated.type === 'consultation' ? 'Expert Consultation' : 'Legal Report';
        try {
          const emailRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${_rk}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              from: 'SatLegal Payments <support@satlegal.in>',
              to: [email],
              subject: `✅ Payment Confirmed — SatLegal ${typeName}`,
              html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">
                <div style="background:linear-gradient(135deg,#0d3d0d,#1a6b1a);padding:28px 24px;border-radius:10px 10px 0 0;text-align:center">
                  <h1 style="color:#fff;font-size:20px;margin:0">Payment Confirmed ✅</h1>
                  <p style="color:rgba(255,255,255,.8);margin:6px 0 0;font-size:13px">Thank you for choosing SatLegal</p>
                </div>
                <div style="background:#fff;padding:24px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 10px 10px">
                  <p>Dear <strong>${firstname || 'User'}</strong>,</p>
                  <p style="line-height:1.7">Your payment of <strong>₹${updated.amount}</strong> for <strong>${typeName}</strong> has been confirmed.</p>
                  <div style="background:#f0fdf4;border:1px solid #86efac;border-radius:8px;padding:14px 18px;margin:16px 0;font-size:13px">
                    <strong>Order ID:</strong> ${txnid}<br/>
                    <strong>PayU Ref:</strong> ${mihpayid}<br/>
                    <strong>Amount:</strong> ₹${updated.amount}<br/>
                    <strong>Status:</strong> Verified ✅
                  </div>
                  <a href="https://satlegal.in" style="display:inline-block;background:#138808;color:#fff;border-radius:8px;padding:12px 22px;text-decoration:none;font-size:14px;font-weight:700;margin-top:8px">Go to SatLegal →</a>
                  <p style="font-size:11px;color:#9ca3af;margin-top:20px">SatLegal · satlegal.in · support@satlegal.in</p>
                </div>
              </div>`
            })
          });
          console.log('[payment success email] sent status=%s', emailRes.status);
        } catch(e) {
          console.error('[payment success email] FAILED:', e.message);
        }
      }

      console.log('[payment/callback/success] txnid=%s mihpayid=%s amount=%s', txnid, mihpayid, amount);
      return res.redirect(302,
        `${base}/payment/success.html?orderId=${encodeURIComponent(txnid)}&mihpayid=${encodeURIComponent(mihpayid || '')}&amount=${encodeURIComponent(amount || '')}&type=${encodeURIComponent(updated.type || udf1 || 'report')}`
      );
    } catch (err) {
      console.error('[payment/callback/success]', err.message);
      const base = baseUrl(req);
      return res.redirect(302, `${base}/payment/failure.html?reason=server_error`);
    }
  }

  // ── POST /api/payment/callback/failure — PayU posts here on failure ─────────
  if (reqPath === '/api/payment/callback/failure') {
    if (req.method !== 'POST') return res.status(405).end();
    try {
      const p = req.body || {};
      const { txnid, status, error_Message } = p;

      if (txnid) {
        await connectDB();
        const { Payment } = getModels();
        await Payment.findOneAndUpdate(
          { orderId: txnid },
          { status: 'rejected', metadata: { payuStatus: status, error_Message, ...p } }
        );
      }

      console.log('[payment/callback/failure] txnid=%s status=%s', txnid, status);
      const base = baseUrl(req);
      return res.redirect(302,
        `${base}/payment/failure.html?orderId=${encodeURIComponent(txnid || '')}&status=${encodeURIComponent(status || 'failed')}`
      );
    } catch (err) {
      console.error('[payment/callback/failure]', err.message);
      const base = baseUrl(req);
      return res.redirect(302, `${base}/payment/failure.html?reason=server_error`);
    }
  }

  // ── GET /api/payment/status — check order status (?orderId=...) ─────────────
  if (reqPath === '/api/payment/status') {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    try {
      await connectDB();
      const { Payment } = getModels();
      const { orderId } = req.query || {};
      if (!orderId) return res.status(400).json({ success: false, message: 'orderId required' });
      const p = await Payment.findOne({ orderId }).select('orderId amount type status verifiedAt createdAt').lean();
      if (!p) return res.status(404).json({ success: false, message: 'Order not found' });
      return res.json({ success: true, payment: p });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  try {
    await connectDB();

    // ── POST: record a sale (public — called fire-and-forget from index.html) ──
    if (req.method === 'POST') {
      if (JSON.stringify(req.body || {}).length > 10000) return res.status(413).json({ error: 'Payload too large' });
      res.status(200).json({ success: true });

      const body = req.body || {};
      if (!body.id && !body.email) return;

      try {
        await Sale.findOneAndUpdate(
          { id: body.id || body.email + '_' + Date.now() },
          {
            $set: {
              name:   body.name  || '',
              email:  body.email || '',
              phone:  body.phone || '',
              plan:   body.plan  || 'report',
              amt:    parseInt(body.amt) || 0,
              status: body.status || 'signup_completed',
              laws:   Array.isArray(body.laws) ? body.laws.slice(0, 5) : [],
              ...(body.payu_txnid    ? { payu_txnid:    body.payu_txnid    } : {}),
              ...(body.payu_mihpayid ? { payu_mihpayid: body.payu_mihpayid } : {}),
              ts: body.ts ? new Date(body.ts) : new Date()
            }
          },
          { upsert: true, new: true }
        );
      } catch (e) {
        console.error('[sales POST]', e.message);
      }
      return;
    }

    // ── GET: list sales (admin only) ──────────────────────────────────────────
    if (req.method === 'GET') {
      if (!isAdmin(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

      const limit  = Math.min(parseInt(req.query?.limit) || 500, 2000);
      const skip   = parseInt(req.query?.skip) || 0;
      const q      = req.query?.q || '';
      const plan   = req.query?.plan || '';
      const status = req.query?.status || '';

      const filter = {};
      if (q) {
        filter.$or = [
          { name:  { $regex: q, $options: 'i' } },
          { email: { $regex: q, $options: 'i' } },
          { phone: { $regex: q, $options: 'i' } }
        ];
      }
      if (plan)   filter.plan   = plan;
      if (status) filter.status = status;

      const [sales, total] = await Promise.all([
        Sale.find(filter).sort({ ts: -1 }).skip(skip).limit(limit).lean(),
        Sale.countDocuments(filter)
      ]);

      const allSales = await Sale.find({}).lean();
      const kpi = {
        total:   allSales.reduce((s, t) => s + (t.amt || 0), 0),
        count:   allSales.length,
        reports: allSales.filter(s => s.plan === 'report').length,
        consult: allSales.filter(s => s.plan === 'consultation').length
      };

      return res.json({ success: true, sales, total, kpi });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[sales]', err.message);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
