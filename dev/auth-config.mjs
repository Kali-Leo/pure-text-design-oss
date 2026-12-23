import { anonymous } from 'better-auth/plugins/anonymous';
import { captcha } from 'better-auth/plugins/captcha';
import { jwt } from 'better-auth/plugins/jwt';
import { haveIBeenPwned } from 'better-auth/plugins/haveibeenpwned';
import { APIError } from 'better-auth/api';

export const AUTH_BASE = '/auth';

export const JWT_ISSUER = 'ptd-auth', JWT_AUDIENCE = 'ptd-api', JWT_ALG = 'EdDSA';

export const AUTH_TABLES = { user: 'ptd_auth_user', session: 'ptd_auth_session', account: 'ptd_auth_account', verification: 'ptd_auth_verification', jwks: 'ptd_auth_jwks', rateLimit: 'ptd_auth_rate_limit' };

export function authOptions({ pool, env, onLinkAccount, isDisposable, site }) {
  const origins = String(env.PTD_TRUSTED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const perMinute = Math.max(0, Math.floor(Number(env.PTD_AUTH_RL || 0)));
  const limited = perMinute ? { window: 60, max: perMinute } : null;
  const captchaOn = !!site && env.PTD_CAPTCHA === '1' && !!env.TURNSTILE_SECRET_KEY;
  const hosts = origins.map(o => { try { return new URL(o).host; } catch (e) { return ''; } }).filter(Boolean);
  return {
    database: pool,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: { allowedHosts: hosts.length ? hosts : ['invalid.invalid'] },
    basePath: AUTH_BASE,
    trustedOrigins: origins,
    telemetry: { enabled: false },
    emailAndPassword: { enabled: true, disableSignUp: env.PTD_NO_SIGNUP === '1' },
    user: { modelName: AUTH_TABLES.user },
    session: { modelName: AUTH_TABLES.session },
    account: { modelName: AUTH_TABLES.account },
    verification: { modelName: AUTH_TABLES.verification },

    rateLimit: { enabled: true, storage: 'database', modelName: AUTH_TABLES.rateLimit, window: 60, max: 100, customRules: limited ? { '/sign-in/email': limited, '/sign-up/email': limited, '/sign-in/anonymous': limited } : {} },
    advanced: {
      useSecureCookies: false,
      trustedProxyHeaders: true,
      database: { generateId: 'uuid' },
      cookiePrefix: 'ptd-' + String(env.PTD_PROJECT || 'app').replace(/[^\w-]/g, ''),
      ipAddress: { ipAddressHeaders: ['x-ptd-client-ip'] },
    },
    databaseHooks: {
      user: { create: { before: async user => {
        if (env.PTD_BLOCK_DISPOSABLE === '1' && !user.isAnonymous && isDisposable && isDisposable(user.email)) throw new APIError('BAD_REQUEST', { message: 'Do not accept one-time email' });
        return { data: user };
      } } },
    },
    plugins: [

      ...(env.PTD_ANON === '1' ? [anonymous({ emailDomainName: 'anonymous.invalid', onLinkAccount })] : []),

      ...(env.PTD_HIBP === '1' ? [haveIBeenPwned({ customPasswordCompromisedMessage: 'This password has appeared in publicly disclosed passwords, Change this' })] : []),

      jwt({ jwt: { expirationTime: '15m', issuer: JWT_ISSUER, audience: JWT_AUDIENCE }, jwks: { keyPairConfig: { alg: JWT_ALG } }, schema: { jwks: { modelName: AUTH_TABLES.jwks } } }),

      ...(captchaOn ? [captcha({ provider: 'cloudflare-turnstile', secretKey: env.TURNSTILE_SECRET_KEY, endpoints: ['/sign-up/email', '/sign-in/email', '/request-password-reset', '/sign-in/anonymous'] })] : []),
    ],
  };
}
