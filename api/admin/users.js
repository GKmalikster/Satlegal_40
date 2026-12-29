/**
 * GET /api/admin/users   → list users (with filters)
 * POST /api/admin/users  → create user
 * PUT /api/admin/users   → update user role
 *
 * Also serves:
 *   POST /api/admin-login  → admin login (token issuance)
 *   legacy /api/admin-users route (admin/dashboard.html)
 *
 * Requires admin session token in Authorization header (except admin-login).
 */

const crypto = require('crypto');
const { connectDB, isAdmin, verifyToken, makeToken, getModels } = require('../_db');

const VALID_ROLES = ['end_user', 'tester', 'lawyer', 'admin'];

// ── In-memory rate limiter for /api/admin-login ───────────────────────────────
const _rl = new Map();
const RL_MAX = 5, RL_WIN = 15 * 60 * 1000;
function _rlCheck(ip) {
  const now = Date.now(), e = _rl.get(ip) || { n: 0, t: now };
  if (now - e.t > RL_WIN) { _rl.set(ip, { n: 1, t: now }); return true; }
  if (e.n >= RL_MAX) return false;
  e.n++; _rl.set(ip, e); return true;
}

// ── Load admin users from env vars — NO hardcoded fallbacks ──────────────────
// Set ADMIN_USERS (JSON array) for multiple admins, or ADMIN_EMAIL + ADMIN_PASSWORD for one.
// If neither is configured the login endpoint returns 503.
function _getAdmins() {
  if (process.env.ADMIN_USERS) {
    try { return JSON.parse(process.env.ADMIN_USERS); } catch { return []; }
  }
  const email    = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) return [];           // no credentials configured → login will 503
  return [{ email, password, name: 'SatLegal Admin', role: 'superadmin' }];
}

// ── Timing-safe string comparison (prevents timing-based credential leakage) ──
function _safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  // Always run timingSafeEqual on equal-length buffers to prevent length leakage
  const safe = Buffer.alloc(Math.max(ba.length, bb.length));
  ba.copy(safe); // fill with a, compare with padded b
  const bb2 = Buffer.alloc(safe.length); bb.copy(bb2);
  const match = crypto.timingSafeEqual(safe, bb2);
  return match && ba.length === bb.length;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  try {
    const [salt, hash] = stored.split(':');
    const attempt = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(attempt, 'hex'));
  } catch { return false; }
}

module.exports = async function handler(req, res) {
  const ALLOWED = ['https://satlegal.in','https://www.satlegal.in','https://satlegal-40.vercel.app'];
  const origin  = req.headers['origin'] || '';
  res.setHeader('Access-Control-Allow-Origin',  ALLOWED.includes(origin) ? origin : '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // ── POST /api/admin-login — token issuance (no auth required) ──────────────
  const reqPath = (req.url || '').split('?')[0];
  if (reqPath === '/api/admin-login') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!process.env.ADMIN_SECRET) {
      return res.status(503).json({ success: false, message: 'Server configuration error.' });
    }
    const admins = _getAdmins();
    if (!admins.length) {
      return res.status(503).json({ success: false, message: 'Server configuration error.' });
    }
    // Check credentials BEFORE rate limiting — blank-body probes should not consume rate limit slots
    const { email = '', password = '' } = req.body || {};
    if (!email || !password) return res.status(400).json({ success: false, message: 'email and password required' });
    const ip = ((req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0]).trim();
    if (!_rlCheck(ip)) {
      return res.status(429).json({ success: false, message: 'Too many login attempts. Wait 15 minutes.' });
    }
    const emailNorm = email.toLowerCase().trim();
    const user = admins.find(u => u.email.toLowerCase() === emailNorm && _safeEqual(u.password, password));
    if (!user) return res.status(401).json({ success: false, message: 'Invalid email or password' });
    const token = makeToken(user.email, user.role);
    return res.json({ success: true, token, user: { email: user.email, name: user.name, role: user.role } });
  }

  // ── POST /api/auth/signup — public user registration ────────────────────────
  if (reqPath === '/api/auth/signup') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    try {
      await connectDB();
      const { User } = getModels();
      const { name, email: emailRaw, phone: phoneRaw, password, userId: rawUserId, gender, userType, state, city } = req.body || {};
      // Accept userId as fallback (sent by some frontend versions)
      const email = emailRaw || (rawUserId && rawUserId.includes('@') ? rawUserId : '') || '';
      const phone = phoneRaw || (rawUserId && !rawUserId.includes('@') ? rawUserId.replace(/\D/g,'') : '') || '';
      if (!name || !email || !password) {
        return res.status(400).json({ success: false, message: 'Name, email and password are required' });
      }
      if (password.length < 6) {
        return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
      }
      const existing = await User.findOne({ email: String(email).toLowerCase() });
      if (existing) {
        return res.status(409).json({ success: false, message: 'Email already registered. Please login.' });
      }
      const VALID_UTYPES = ['individual', 'business', 'ngo', 'student', 'other'];
      const user = await User.create({
        name: String(name).slice(0, 100),
        email: String(email).toLowerCase().slice(0, 200),
        phone: String(phone).slice(0, 20),
        password: hashPassword(String(password)),
        role: 'user',
        gender: ['male','female','other','prefer_not_to_say'].includes(gender) ? gender : 'prefer_not_to_say',
        userType: VALID_UTYPES.includes(userType) ? userType : 'individual',
        state: String(state || '').slice(0, 50),
        city: String(city || '').slice(0, 100),
        status: 'active',
        isVerified: false
      });
      const token = makeToken(user.email, user.role);
      console.log('[auth/signup] new user:', user.email.slice(0,3) + '***');

      // Welcome email — awaited so Vercel doesn't kill it before it sends
      const _rk = process.env.RESEND_API_KEY;
      if (_rk) {
        const _firstName = String(user.name).split(' ')[0];
        const _location  = [user.city, user.state].filter(Boolean).join(', ') || '—';
        const _uType     = ({ individual:'Individual', business:'Business', ngo:'NGO / Non-Profit', student:'Student', other:'Other' })[user.userType] || 'Individual';
        try {
          const emailRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${_rk}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              from: 'SatLegal <support@satlegal.in>',
              to: [user.email],
              subject: 'Welcome to SatLegal — India\'s AI-Powered Legal Assistant',
              html: `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;color:#1a1a1a">
                <div style="background:linear-gradient(135deg,#0d3d0d,#1a6b1a);padding:32px 28px;border-radius:10px 10px 0 0;text-align:center">
                  <img src="https://satlegal.in/assets/logo.png" alt="SatLegal" style="height:48px;margin-bottom:12px" />
                  <h1 style="color:#fff;font-size:22px;margin:0">Welcome aboard, ${_firstName}!</h1>
                  <p style="color:rgba(255,255,255,0.85);margin:8px 0 0;font-size:14px">India's first AI-assisted legal rights platform 🇮🇳</p>
                </div>
                <div style="background:#fff;padding:28px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 10px 10px">
                  <p style="font-size:15px;line-height:1.6">Dear <strong>${_firstName}</strong>,</p>
                  <p style="font-size:14px;line-height:1.8;color:#374151">Welcome to SatLegal — India's first AI-assisted platform to understand your legal rights. Your account is now active.</p>
                  <div style="background:#f0fbf0;border:1px solid #a8e8a4;border-radius:8px;padding:16px 20px;margin:20px 0;font-size:13px;color:#1a3a1a">
                    <strong>📋 Your account details:</strong><br/><br/>
                    <strong>Name:</strong> ${user.name}<br/>
                    <strong>Email:</strong> ${user.email}<br/>
                    ${user.phone ? `<strong>Phone:</strong> ${user.phone}<br/>` : ''}
                    <strong>Account Type:</strong> ${_uType}<br/>
                    ${_location !== '—' ? `<strong>Location:</strong> ${_location}<br/>` : ''}
                  </div>
                  <a href="https://satlegal.in" style="display:inline-block;margin-top:8px;background:#138808;color:#fff;border-radius:8px;padding:12px 24px;text-decoration:none;font-size:14px;font-weight:700">Start My Legal Analysis →</a>
                  <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0"/>
                  <p style="font-size:12px;color:#9ca3af;margin:0">SatLegal · Legal information made accessible · <a href="https://satlegal.in" style="color:#9ca3af">satlegal.in</a><br/>If you didn't create this account, contact us at <a href="mailto:support@satlegal.in" style="color:#9ca3af">support@satlegal.in</a>.</p>
                </div>
              </div>`
            })
          });
          const emailStatus = emailRes.status;
          console.log('[welcome email] sent to', user.email.slice(0,3)+'*** status='+emailStatus);
        } catch(e) {
          console.error('[welcome email] FAILED:', e.message);
        }
      } else {
        console.warn('[welcome email] RESEND_API_KEY not set — email skipped');
      }

      return res.status(201).json({
        success: true,
        message: 'Account created successfully',
        token,
        user: { id: user._id, name: user.name, email: user.email, role: user.role }
      });
    } catch (err) {
      console.error('[auth/signup]', err.message);
      if (err.code === 11000) return res.status(409).json({ success: false, message: 'Email already registered.' });
      return res.status(500).json({ success: false, message: 'Registration failed. Please try again.' });
    }
  }

  // ── POST /api/auth/login — public user login ─────────────────────────────────
  if (reqPath === '/api/auth/login') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    // Check credentials BEFORE rate limiting — blank-body probes should not consume rate limit slots
    // Frontend sends `userId` (email OR 10-digit mobile); older clients send `email`.
    const { email: emailRaw, userId: loginId, password } = req.body || {};
    const email = String(emailRaw || loginId || '').trim();
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password required' });
    }
    const ip = ((req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0]).trim();
    if (!_rlCheck(ip)) {
      return res.status(429).json({ success: false, message: 'Too many login attempts. Wait 15 minutes.' });
    }
    try {
      await connectDB();
      const { User } = getModels();
      // Look up by email, or by mobile number when the ID has no "@" (read-only query on existing fields)
      const _digits = String(email).replace(/\D/g, '');
      const user = email.includes('@')
        ? await User.findOne({ email: email.toLowerCase() })
        : (_digits.length >= 10 ? await User.findOne({ phone: _digits.slice(-10) }) : null);
      if (!user || !verifyPassword(password, user.password)) {
        return res.status(401).json({ success: false, message: 'Invalid email or password' });
      }
      if (user.status === 'suspended') {
        return res.status(403).json({ success: false, message: 'Account suspended. Contact support.' });
      }
      await User.findByIdAndUpdate(user._id, { lastLogin: new Date() });
      const token = makeToken(user.email, user.role);
      return res.json({
        success: true,
        token,
        user: { id: user._id, name: user.name, email: user.email, role: user.role }
      });
    } catch (err) {
      console.error('[auth/login]', err.message);
      return res.status(500).json({ success: false, message: 'Login failed. Please try again.' });
    }
  }

  // ── GET /api/auth/me — return authenticated user's profile ───────────────────
  if (reqPath === '/api/auth/me') {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const auth = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    const decoded = verifyToken(auth);
    if (!decoded) return res.status(401).json({ success: false, message: 'Not authenticated' });
    try {
      await connectDB();
      const { User } = getModels();
      const user = await User.findOne({ email: decoded.email })
        .select('-password -resetPasswordToken -verificationToken');
      if (!user) return res.status(404).json({ success: false, message: 'User not found' });
      return res.json({ success: true, user });
    } catch (err) {
      console.error('[auth/me]', err.message);
      return res.status(500).json({ success: false, message: 'Server error' });
    }
  }

  // ── /api/auth/logout — token is client-side; just acknowledge ────────────────
  if (reqPath === '/api/auth/logout') {
    return res.json({ success: true });
  }

  // ── /api/user/profile — authenticated user's own profile ─────────────────────
  if (reqPath === '/api/user/profile') {
    const auth = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    const decoded = verifyToken(auth);
    if (!decoded) return res.status(401).json({ success: false, message: 'Not authenticated' });
    try {
      await connectDB();
      const { User } = getModels();
      if (req.method === 'GET') {
        const user = await User.findOne({ email: decoded.email }).select('-password -resetPasswordToken -verificationToken');
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });
        return res.json({ success: true, user });
      }
      if (req.method === 'PUT') {
        const { name, phone, gender, userType, state, city } = req.body || {};
        const update = {};
        if (name) update.name = String(name).slice(0, 100);
        if (phone !== undefined) update.phone = String(phone).slice(0, 20);
        if (['male','female','other','prefer_not_to_say'].includes(gender)) update.gender = gender;
        if (['individual','business','ngo','student','other'].includes(userType)) update.userType = userType;
        if (state !== undefined) update.state = String(state).slice(0, 50);
        if (city !== undefined) update.city = String(city).slice(0, 100);
        const user = await User.findOneAndUpdate({ email: decoded.email }, { $set: update }, { new: true, select: '-password' });
        return res.json({ success: true, user, message: 'Profile updated.' });
      }
      return res.status(405).json({ error: 'Method not allowed' });
    } catch (err) {
      console.error('[user/profile]', err.message);
      return res.status(500).json({ success: false, message: 'Server error' });
    }
  }

  // ── /api/user/dashboard-stats — authenticated user's dashboard ───────────────
  if (reqPath === '/api/user/dashboard-stats') {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const auth = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    const decoded = verifyToken(auth);
    if (!decoded) return res.status(401).json({ success: false, message: 'Not authenticated' });
    try {
      await connectDB();
      const { User, CaseInquiry } = getModels();
      const user = await User.findOne({ email: decoded.email }).select('_id');
      if (!user) return res.status(404).json({ success: false, message: 'User not found' });
      const [totalInquiries, assessedInquiries, lawyerRequested] = await Promise.all([
        CaseInquiry.countDocuments({ userId: user._id }),
        CaseInquiry.countDocuments({ userId: user._id, status: { $in: ['assessed','completed'] } }),
        CaseInquiry.countDocuments({ userId: user._id, status: 'lawyer_requested' })
      ]);
      const recentInquiries = await CaseInquiry.find({ userId: user._id }).sort({ createdAt: -1 }).limit(5).lean();
      return res.json({ success: true, stats: { totalInquiries, assessedInquiries, lawyerRequested }, recentInquiries, recentTransactions: [] });
    } catch (err) {
      console.error('[user/dashboard-stats]', err.message);
      return res.status(500).json({ success: false, message: 'Server error' });
    }
  }

  // ── /api/user/transactions — returns empty (no transaction model yet) ─────────
  if (reqPath === '/api/user/transactions') {
    const auth = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    const decoded = verifyToken(auth);
    if (!decoded) return res.status(401).json({ success: false, message: 'Not authenticated' });
    return res.json({ success: true, transactions: [] });
  }

  if (!isAdmin(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

  await connectDB();
  const { User } = getModels();

  // ── GET: List users ─────────────────────────────────────────────────────────
  if (req.method === 'GET') {
    try {
      const { search = '', role = '', state = '', userType = '', limit = 200 } = req.query;
      const filter = {};
      if (search) {
        const safe = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 100);
        filter.$or = [
          { name:  { $regex: safe, $options: 'i' } },
          { email: { $regex: safe, $options: 'i' } },
          { phone: { $regex: safe, $options: 'i' } }
        ];
      }
      if (role)     filter.role     = String(role).slice(0, 30);
      if (state)    filter.state    = String(state).slice(0, 50);
      if (userType) filter.userType = String(userType).slice(0, 30);

      const users = await User.find(filter)
        .sort({ createdAt: -1 })
        .limit(Math.min(parseInt(limit) || 200, 500))
        .select('-password -resetPasswordToken -verificationToken');

      return res.json({ success: true, users, total: users.length });
    } catch (err) {
      console.error('[admin/users GET]', err.message);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  // ── POST: Create user ───────────────────────────────────────────────────────
  if (req.method === 'POST') {
    try {
      const { name, email, phone, password, role, specialization, city } = req.body || {};
      if (!name || !email || !password) {
        return res.status(400).json({ success: false, message: 'name, email, password required' });
      }
      if (!VALID_ROLES.includes(role)) {
        return res.status(400).json({ success: false, message: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}` });
      }
      if (password.length < 8) {
        return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
      }

      const existing = await User.findOne({ email: email.toLowerCase() });
      if (existing) {
        return res.status(409).json({ success: false, message: 'Email already registered' });
      }

      const user = await User.create({
        name: String(name).slice(0, 100),
        email: String(email).toLowerCase().slice(0, 200),
        phone: String(phone || '').slice(0, 20),
        password: hashPassword(password),
        role,
        city: String(city || '').slice(0, 100),
        specialization: String(specialization || '').slice(0, 100),
        status: 'active'
      });

      return res.status(201).json({
        success: true,
        message: 'User created',
        user: { id: user._id, name: user.name, email: user.email, role: user.role }
      });
    } catch (err) {
      console.error('[admin/users POST]', err.message);
      if (err.code === 11000) {
        return res.status(409).json({ success: false, message: 'Duplicate email or field' });
      }
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  // ── PUT: Update user role ───────────────────────────────────────────────────
  if (req.method === 'PUT') {
    try {
      const { userId, role } = req.body || {};
      if (!userId || !role) {
        return res.status(400).json({ success: false, message: 'userId and role required' });
      }
      if (!VALID_ROLES.includes(role)) {
        return res.status(400).json({ success: false, message: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}` });
      }

      const user = await User.findByIdAndUpdate(
        userId,
        { role },
        { new: true, select: '_id name email role' }
      );
      if (!user) return res.status(404).json({ success: false, message: 'User not found' });

      return res.json({ success: true, message: 'Role updated', user });
    } catch (err) {
      console.error('[admin/users PUT]', err.message);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
