import crypto from 'node:crypto';
import type { Request, Response } from 'express';

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 8;

const sessionSecret =
  (process.env.ADMIN_SESSION_SECRET && process.env.ADMIN_SESSION_SECRET.length >= 16
    ? process.env.ADMIN_SESSION_SECRET
    : '') || crypto.randomBytes(32).toString('hex');

interface ClaimedAdmin {
  username: string;
  salt: string;
  hash: string;
}

let claimedAdmin: ClaimedAdmin | null = null;
const revokedTokenIds = new Set<string>();
const failedAttempts = new Map<string, { count: number; resetAt: number }>();

function safeEqualText(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function hashPassword(password: string, saltHex?: string): { salt: string; hash: string } {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash: derived };
}

function verifyScrypt(password: string, record: ClaimedAdmin): boolean {
  const derived = crypto.scryptSync(password, record.salt, 64);
  const stored = Buffer.from(record.hash, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

function isEnvConfigured(): boolean {
  const user = (process.env.ADMIN_USERNAME || '').trim();
  const pass = process.env.ADMIN_PASSWORD || '';
  return user.length >= 3 && pass.length >= 6;
}

function signToken(username: string): { token: string; expiresAt: number } {
  const jti = crypto.randomBytes(12).toString('hex');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({ u: username, exp: expiresAt, jti }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', sessionSecret)
    .update(payload)
    .digest('base64url');
  return { token: `${payload}.${sig}`, expiresAt };
}

export function verifyAdminBearerToken(req: Request): { valid: boolean; username?: string; jti?: string } {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return { valid: false };
  const raw = header.slice(7).trim();
  const parts = raw.split('.');
  if (parts.length !== 2) return { valid: false };
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac('sha256', sessionSecret)
    .update(payloadB64)
    .digest('base64url');
  if (!safeEqualText(sigB64, expectedSig)) return { valid: false };
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      u?: string;
      exp?: number;
      jti?: string;
    };
    if (!parsed.u || !parsed.exp || !parsed.jti) return { valid: false };
    if (Date.now() > parsed.exp) return { valid: false };
    if (revokedTokenIds.has(parsed.jti)) return { valid: false };
    return { valid: true, username: parsed.u, jti: parsed.jti };
  } catch {
    return { valid: false };
  }
}

function getClientKey(req: Request): string {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
}

function checkRateLimit(key: string): boolean {
  const now = Date.now();
  const entry = failedAttempts.get(key);
  if (!entry || now > entry.resetAt) return true;
  return entry.count < MAX_LOGIN_ATTEMPTS;
}

function recordFailure(key: string): void {
  const now = Date.now();
  const entry = failedAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    failedAttempts.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearFailures(key: string): void {
  failedAttempts.delete(key);
}

export function handleAdminStatus(req: Request, res: Response): void {
  const session = verifyAdminBearerToken(req);
  res.json({
    envConfigured: isEnvConfigured(),
    claimed: Boolean(claimedAdmin),
    authenticated: session.valid,
    username: session.valid ? session.username : null,
  });
}

export function handleAdminSetup(req: Request, res: Response): void {
  if (isEnvConfigured() || claimedAdmin) {
    res.status(409).json({ error: 'Admin credentials are already configured.' });
    return;
  }
  const body = (req.body ?? {}) as { username?: unknown; password?: unknown };
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (username.length < 3 || username.length > 64) {
    res.status(400).json({ error: 'Username must be between 3 and 64 characters.' });
    return;
  }
  if (password.length < 8 || password.length > 128) {
    res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
    return;
  }
  const hashed = hashPassword(password);
  claimedAdmin = { username, salt: hashed.salt, hash: hashed.hash };
  const issued = signToken(username);
  res.json({
    authenticated: true,
    username,
    token: issued.token,
    expiresAt: issued.expiresAt,
  });
}

export function handleAdminLogin(req: Request, res: Response): void {
  const key = getClientKey(req);
  if (!checkRateLimit(key)) {
    res.status(429).json({ error: 'Too many login attempts. Please wait 10 minutes.' });
    return;
  }

  const body = (req.body ?? {}) as { username?: unknown; password?: unknown };
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (!username || !password) {
    res.status(400).json({ error: 'Username and password are required.' });
    return;
  }

  let matched = false;
  if (isEnvConfigured()) {
    const envUser = (process.env.ADMIN_USERNAME || '').trim();
    const envPass = process.env.ADMIN_PASSWORD || '';
    matched = safeEqualText(username, envUser) && safeEqualText(password, envPass);
  } else if (claimedAdmin) {
    matched = safeEqualText(username, claimedAdmin.username) && verifyScrypt(password, claimedAdmin);
  } else {
    res.status(409).json({ error: 'Admin password is not configured yet. Set up credentials or use Google Admin sign-in.' });
    return;
  }

  if (!matched) {
    recordFailure(key);
    res.status(401).json({ error: 'Invalid admin username or password.' });
    return;
  }

  clearFailures(key);
  const issued = signToken(username);
  res.json({
    authenticated: true,
    username,
    token: issued.token,
    expiresAt: issued.expiresAt,
  });
}

export function handleAdminLogout(req: Request, res: Response): void {
  const session = verifyAdminBearerToken(req);
  if (session.valid && session.jti) {
    revokedTokenIds.add(session.jti);
  }
  res.json({ ok: true });
}
