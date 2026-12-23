import pg from 'pg';
import { createLocalJWKSet, jwtVerify } from 'jose';
import DISPOSABLE_TXT from './vendor/disposable-domains.txt';
import { JWT_ISSUER, JWT_AUDIENCE, JWT_ALG } from './auth-config.mjs';
import { S3Client, PutObjectCommand, GetObjectCommand, CopyObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const env: Record<string, string | undefined> = process.env;
export const _: Record<string, any> = {};

const DATE_AS_TEXT: Record<number, (v: string) => any> = { 1082: v => v, 1184: v => new Date(v).toISOString(), 1114: v => new Date(v + 'Z').toISOString() };
const types = { getTypeParser: (oid: number, format?: any) => DATE_AS_TEXT[oid] || (pg.types.getTypeParser as any)(oid, format) };
export const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 5, idleTimeoutMillis: 30000, types } as any);
export const authPool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 3, idleTimeoutMillis: 30000 });
export const query = async (text: string, values: any[] = []): Promise<any[]> => (await pool.query(text, values)).rows;

let keys: { at: number; set: any } = { at: 0, set: null };
async function keySet() {
  if (!keys.set || Date.now() - keys.at > 60000) { const rows = await query('select id, "publicKey" from public.ptd_auth_jwks'); keys = { at: Date.now(), set: createLocalJWKSet({ keys: rows.map((r: any) => Object.assign(JSON.parse(r.publicKey), { kid: r.id })) }) }; }
  return keys.set;
}
export const subOf = async (token: string): Promise<string | null> => { try { const { payload } = await jwtVerify(token, await keySet(), { issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithms: [JWT_ALG] }); return typeof payload.sub === 'string' ? payload.sub : null; } catch (e) { return null; } };
export async function userOf(request: Request): Promise<string | null> {
  const h = request.headers.get('authorization') || '';
  return h.startsWith('Bearer ') ? subOf(h.slice(7)) : null;
}

const DISPOSABLE = new Set(String(DISPOSABLE_TXT).split('\n').map(x => x.trim().toLowerCase()).filter(Boolean));
export const isDisposable = (email: string) => { const d = String(email || '').toLowerCase().split('@')[1] || ''; return d.split('.').some((_x, i, a) => DISPOSABLE.has(a.slice(i).join('.'))); };

const CORS: Record<string, string> = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type' };
export const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: Object.assign({ 'content-type': 'application/json' }, CORS) });

const BUCKET = env.PTD_BUCKET || 'files';
const s3 = new S3Client({ endpoint: env.AWS_ENDPOINT_URL_S3, region: env.AWS_REGION || 'auto', forcePathStyle: true, credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID || '', secretAccessKey: env.AWS_SECRET_ACCESS_KEY || '' } });
export const uploadUrl = (key: string) => getSignedUrl(s3, new PutObjectCommand({ Bucket: BUCKET, Key: key }), { expiresIn: 300 });
export const copyFile = (from: string, to: string) => s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${from}`, Key: to }));
export const downloadUrl = (key: string) => getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: key }), { expiresIn: 3600 });

let seenBuild = { at: 0, retire: false };
export async function retired(): Promise<Response | null> {
  const mine = Number(env.PTD_BUILD_SEQ || 0); if (!mine) return null;
  if (Date.now() - seenBuild.at > 3000) {
    let retire = false;
    try { const r = await query('select seq from ptd.deploy where id = 1'); retire = !!r[0] && Number(r[0].seq) > mine; } catch (e) {}
    seenBuild = { at: Date.now(), retire };
  }
  if (!seenBuild.retire) return null;
  setTimeout(() => process.exit(0), 50);
  return new Response(JSON.stringify({ error: 'Changing version, Please try again', retry: true }), { status: 503, headers: Object.assign({ 'content-type': 'application/json', 'retry-after': '1' }, CORS) });
}

export const serve = (handle: (route: string, body: any, request: Request) => Promise<Response>) => ({
  fetch: async (request: Request) => {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const route = new URL(request.url).pathname.replace(/\/+$/, '');
    if (route === '/health') return json({ ok: true, build: env.PTD_BUILD || '' });
    if (request.method !== 'POST') return json({ error: 'method' }, 405);
    let body: any = {}; try { body = await request.json(); } catch (e) {}
    if (body === null || typeof body !== 'object' || Array.isArray(body)) body = {};
    try { return await handle(route, body, request); }
    catch (e: any) { return json({ error: String(e && e.message || 'The operation didnt work, Please try again later').slice(0, 300) }, 400); }
  },
});
