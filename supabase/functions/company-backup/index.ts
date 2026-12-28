// Cloud backup: a full copy of a company's books, sealed on the owner's
// computer with a key only the owner holds, kept here so a lost laptop is not
// lost books.
//
//   app (signed in) --POST /begin--> a link good for one upload --PUT--> private storage
//   app (signed in) --POST /commit--> the copy counts; older copies are thinned out
//   app (signed in) --POST /download--> a link good for five minutes
//
// What is stored is the sealed file. Nothing here can open it: the key is
// worked out from the owner's recovery code on the computer and never sent.
// Every route takes a BalanceIQ sign-in on a plan that includes the cloud, and
// only ever touches the files of that sign-in's own company.
//
// Deployed with the gateway's own sign-in check left on (the default): only the
// app calls this, always signed in. Every route still does its own check below.
// What each route does is in routes.js; this file is the sign-in check and the
// database and storage calls the routes are given.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { requireOrgMember } from '../_shared/auth.ts';
import { canManageBilling } from '../_shared/billingRules.ts';
import * as core from './core.js';
import { createRoutes } from './routes.js';
import { ACCESS_PREFIX } from '../ai-relay/core.js';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const REFRESH_PREFIX = 'biqf_';

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const bucket = () => admin.storage.from(core.BUCKET);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(body == null ? null : JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

async function readJson(req: Request, max = 64 * 1024): Promise<Record<string, unknown> | null> {
  if (Number(req.headers.get('content-length') || 0) > max) return null;
  let text = '';
  try { text = await req.text(); } catch (_) { return null; }
  if (text.length > max) return null;
  try {
    const o = JSON.parse(text || '{}');
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch (_) { return null; }
}

// A BalanceIQ sign-in (never a key issued by the AI relay), the company it
// belongs to, that company's plan, and whether the person may manage the
// account. The company always comes from the sign-in: no route takes a company
// id from the request.
async function owner(req: Request) {
  const authHeader = req.headers.get('authorization') || '';
  const token = authHeader.replace(/^Bearer /i, '').trim();
  if (!token || token.startsWith(ACCESS_PREFIX) || token.startsWith(REFRESH_PREFIX)) return { refusal: json({ error: 'unauthorized' }, 401) };
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return { refusal: json({ error: 'unauthorized' }, 401) };
  const { data: row } = await admin.from('users').select('org_id, role').eq('id', data.user.id).maybeSingle();
  if (!row?.org_id) return { refusal: json({ error: 'forbidden' }, 403) };
  // The standing check every privileged function makes, with the user's own rights.
  try { await requireOrgMember(req, row.org_id); } catch (res) { if (res instanceof Response) return { refusal: json({ error: 'forbidden' }, 403) }; throw res; }
  const { data: org } = await admin.from('organizations').select('id, plan').eq('id', row.org_id).maybeSingle();
  if (!org) return { refusal: json({ error: 'forbidden' }, 403) };
  if (!core.BACKUP_PLANS.includes(org.plan)) return { refusal: json({ error: 'plan' }, 403) };
  // Replacing the key and erasing everything are for the owner or an administrator.
  return { who: { orgId: org.id as string, canManage: canManageBilling(row.role) } };
}

// ── The database and the storage, as the routes use them ─────────────────────
// Every call is narrowed to the company it is given, and a call that fails
// throws: a route never goes on as if an empty answer were a real one.

type Row = Record<string, unknown>;
// deno-lint-ignore no-explicit-any
function must<T>(res: { data: T; error: any }): T {
  if (res.error) throw new Error('store');
  return res.data;
}
const BACKUP_COLUMNS = 'id, org_id, company_id, created_at, completed_at, size_bytes, sha256, schema_version, app_version, key_id, object_path';
const FILE_COLUMNS = 'sha256, size_bytes, key_id, object_path, completed_at';

const store = {
  keyGet: async (orgId: string) =>
    must(await admin.from('company_backup_keys').select('key_id, salt, kdf, created_at').eq('org_id', orgId).maybeSingle()),
  keyPut: async (orgId: string, key: Row, at: string) => {
    must(await admin.from('company_backup_keys').upsert({ org_id: orgId, ...key, created_at: at, updated_at: at }, { onConflict: 'org_id' }));
  },
  keyDelete: async (orgId: string) => { must(await admin.from('company_backup_keys').delete().eq('org_id', orgId)); },

  backupInsert: async (orgId: string, row: Row) => { must(await admin.from('company_backups').insert({ ...row, org_id: orgId })); },
  backupGet: async (orgId: string, id: string) =>
    must(await admin.from('company_backups').select(BACKUP_COLUMNS).eq('org_id', orgId).eq('id', id).maybeSingle()),
  // A company holds a few dozen copies (see the retention rules in core.js).
  backupsOf: async (orgId: string) =>
    must(await admin.from('company_backups').select(BACKUP_COLUMNS).eq('org_id', orgId).order('created_at', { ascending: false }).limit(1000)) || [],
  backupComplete: async (orgId: string, id: string, at: string) => {
    must(await admin.from('company_backups').update({ completed_at: at }).eq('org_id', orgId).eq('id', id));
  },
  backupsDelete: async (orgId: string, ids: string[]) => {
    if (ids.length) must(await admin.from('company_backups').delete().eq('org_id', orgId).in('id', ids));
  },

  filesHave: async (orgId: string, hashes: string[], keyId: string) =>
    (must(await admin.from('company_backup_files').select('sha256')
      .eq('org_id', orgId).eq('key_id', keyId).in('sha256', hashes).not('completed_at', 'is', null)) || []).map((r) => r.sha256 as string),
  fileUpsert: async (orgId: string, row: Row) => {
    must(await admin.from('company_backup_files').upsert({ ...row, org_id: orgId }, { onConflict: 'org_id,sha256' }));
  },
  fileGet: async (orgId: string, sha256: string) =>
    must(await admin.from('company_backup_files').select(FILE_COLUMNS).eq('org_id', orgId).eq('sha256', sha256).maybeSingle()),
  fileComplete: async (orgId: string, sha256: string, at: string) => {
    must(await admin.from('company_backup_files').update({ completed_at: at }).eq('org_id', orgId).eq('sha256', sha256));
  },
  filesCount: async (orgId: string) => {
    const res = await admin.from('company_backup_files').select('sha256', { count: 'exact', head: true }).eq('org_id', orgId).not('completed_at', 'is', null);
    if (res.error) throw new Error('store');
    return res.count || 0;
  },
  filesPage: async (orgId: string, limit: number) =>
    must(await admin.from('company_backup_files').select('sha256, object_path').eq('org_id', orgId).limit(limit)) || [],
  filesDelete: async (orgId: string, hashes: string[]) => {
    if (hashes.length) must(await admin.from('company_backup_files').delete().eq('org_id', orgId).in('sha256', hashes));
  },

  // A link good for one upload to one path of the company's own folder.
  uploadLink: async (path: string, { upsert }: { upsert: boolean }) => {
    const data = must(await bucket().createSignedUploadUrl(path, { upsert }));
    if (!data?.signedUrl) throw new Error('store');
    return data.signedUrl as string;
  },
  downloadLink: async (path: string, seconds: number) => {
    const data = must(await bucket().createSignedUrl(path, seconds));
    if (!data?.signedUrl) throw new Error('store');
    return data.signedUrl as string;
  },
  // The size of a stored file, or null when it is not there. A size that cannot
  // be read is a failure, not a pass: a copy is never counted unchecked.
  objectSize: async (path: string) => {
    const cut = path.lastIndexOf('/');
    const name = path.slice(cut + 1);
    const found = (must(await bucket().list(path.slice(0, cut), { limit: 100, search: name })) || []).find((o) => o.name === name);
    if (!found) return null;
    const size = Number((found.metadata as { size?: number } | null)?.size);
    if (!Number.isFinite(size)) throw new Error('store');
    return size;
  },
  objectsRemove: async (paths: string[]) => { if (paths.length) must(await bucket().remove(paths)); },
  objectsList: async (folder: string, limit: number) =>
    (must(await bucket().list(folder, { limit })) || []).map((o) => o.name as string),
};

const ROUTES = createRoutes(store);

Deno.serve(async (req: Request) => {
  try {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const handler = req.method === 'POST' ? ROUTES[core.routeOf(new URL(req.url).pathname) as keyof typeof ROUTES] : undefined;
    if (!handler) return json({ error: 'not_found' }, 404);
    const caller = await owner(req);
    if (caller.refusal) return caller.refusal;
    const body = await readJson(req);
    if (!body) return json({ error: 'invalid' }, 400);
    const out = await handler(caller.who!, body);
    return json(out.body, out.status);
  } catch (_) {
    // Nothing about the failure is passed on, and no link or key is ever logged.
    return json({ error: 'server_error' }, 500);
  }
});
