import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { openDb, newId, type Db } from '../server/db';
import { buildApp } from '../server/app';
import { hashPassword, _resetLimiter } from '../server/auth';
import { docsFile } from '../server/docs';

const HOST = 'localhost:8780';
let db: Db;
let app: FastifyInstance;
let dir: string;
let owner: string;
let projectId: string;

const cookieOf = (res: any) => `jt_session=${res.cookies.find((x: any) => x.name === 'jt_session').value}`;
const send = (name: string, payload: unknown, cookie = owner) =>
  app.inject({ method: 'POST', url: `/dispatch/${name}`, payload: payload as any, headers: { host: HOST, cookie, 'content-type': 'application/json' } });
const get = (url: string, cookie = owner, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers: { host: HOST, cookie, ...headers } });
const mkUser = async (name: string, role: string) => {
  const id = newId();
  db.prepare('INSERT INTO users (id,email,name,password_hash,created_at) VALUES (?,?,?,?,0)').run(id, `${name}@x.io`, name, hashPassword('pw'));
  db.prepare('INSERT INTO account_roles (user_id, role) VALUES (?, ?)').run(id, role);
  return cookieOf(await app.inject({ method: 'POST', url: '/api/login', payload: { email: `${name}@x.io`, password: 'pw' }, headers: { host: HOST, 'content-type': 'application/json' } }));
};
const site = (slug: string, files: Record<string, string>) => {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(dir, 'docs', slug, p, '..'), { recursive: true });
    writeFileSync(join(dir, 'docs', slug, p), body);
  }
};

beforeEach(async () => {
  _resetLimiter();
  dir = join(homedir(), '.cache/gametracker/scratch', `docs-test-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'files'), { recursive: true });
  db = openDb(':memory:');
  app = buildApp({ db, hosts: [HOST], filesDir: join(dir, 'files') });
  const r = await app.inject({ method: 'POST', url: '/api/setup', payload: { workspaceName: 'W', name: 'Ann', email: 'o@x.io', password: 'pw-owner' }, headers: { host: HOST, 'content-type': 'application/json' } });
  owner = cookieOf(r);
  projectId = (await send('projects/create', { name: 'P' })).json().payload.id;
  site('buildroom', { 'index.html': '<h1>BuildRoom</h1>', '_static/searchtools.js': 'var x=1', 'api/index.html': 'api', 'searchindex.js': 'Search.setIndex({})', '.hidden': 's' });
  site('secret', { 'index.html': 'secret' });
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('project docs sites', () => {
  it('serves a linked site to project members, with its own CSP and types; nothing unlinked, hidden or outside', async () => {
    expect((await get('/docs/buildroom/')).statusCode).toBe(404); // not linked yet
    const linked = await send('projects/update', { id: projectId, docs: [{ slug: 'buildroom', title: 'BuildRoom docs' }] });
    expect(linked.statusCode, linked.body).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/snapshot', headers: { host: HOST, cookie: owner } })).json().projects[0].docs)
      .toEqual([{ slug: 'buildroom', title: 'BuildRoom docs' }]);

    const index = await get('/docs/buildroom/');
    expect(index.statusCode).toBe(200);
    expect(index.body).toBe('<h1>BuildRoom</h1>');
    expect(index.headers['content-type']).toMatch(/^text\/html/);
    expect(index.headers['content-security-policy']).toMatch(/script-src 'self' 'unsafe-inline'/);
    const js = await get('/docs/buildroom/_static/searchtools.js');
    expect(js.headers['content-type']).toMatch(/^text\/javascript/);
    expect((await get('/docs/buildroom/searchindex.js')).body).toBe('Search.setIndex({})');
    expect((await get('/docs/buildroom')).headers.location).toBe('/docs/buildroom/');
    expect((await get('/docs/buildroom/api')).headers.location).toBe('/docs/buildroom/api/');
    expect((await get('/docs/buildroom/api/')).body).toBe('api');
    const lm = index.headers['last-modified'] as string;
    expect((await get('/docs/buildroom/', owner, { 'if-modified-since': lm })).statusCode).toBe(304);

    for (const bad of ['/docs/buildroom/.hidden', '/docs/buildroom/%2e%2e/secret/index.html', '/docs/buildroom/..%2fsecret/index.html', '/docs/buildroom/nope.html', '/docs/secret/', '/docs/Bad/'])
      expect((await get(bad)).statusCode, bad).toBe(404);
    expect(docsFile(join(dir, 'docs', 'buildroom'), '../secret/index.html')).toBeNull();
  });

  it('only people who can see a linking project read it; signed-out people go to sign-in and come back', async () => {
    await send('projects/update', { id: projectId, docs: [{ slug: 'buildroom', title: 'BuildRoom docs' }] });
    const mem = await mkUser('mem', 'member');
    const guest = await mkUser('guest', 'guest');
    expect((await get('/docs/buildroom/', mem)).statusCode).toBe(200);
    expect((await get('/docs/buildroom/', guest)).statusCode).toBe(404);
    db.prepare("UPDATE projects SET visibility='limited' WHERE id=?").run(projectId);
    expect((await get('/docs/buildroom/', mem)).statusCode).toBe(404);
    const out = await get('/docs/buildroom/api/', '');
    expect(out.statusCode).toBe(302);
    expect(out.headers.location).toBe(`/login?next=${encodeURIComponent('/docs/buildroom/api/')}`);
    // Only workspace admins link sites (not a project's own manager); slugs are checked.
    const pm = await mkUser('pm', 'member');
    const pmId = (db.prepare("SELECT id FROM users WHERE email='pm@x.io'").get() as { id: string }).id;
    const other = (await send('projects/create', { name: 'Other' })).json().payload.id;
    db.prepare("INSERT INTO project_access (project_id, user_id, project_role) VALUES (?,?,'producer')").run(other, pmId);
    expect((await send('projects/update', { id: other, name: 'Other 2' }, pm)).statusCode).toBe(200);
    expect((await send('projects/update', { id: other, docs: [{ slug: 'buildroom', title: 'x' }] }, pm)).statusCode).toBe(403);
    expect((await send('projects/update', { id: projectId, docs: [] }, mem)).statusCode).not.toBe(200);
    expect((await send('projects/update', { id: projectId, docs: [{ slug: '../x', title: 'x' }] })).statusCode).toBe(400);
  });

  it('a site swapped by renaming a new folder into place is served at once', async () => {
    await send('projects/update', { id: projectId, docs: [{ slug: 'buildroom', title: 'BuildRoom docs' }] });
    site('buildroom.new', { 'index.html': 'v2' });
    renameSync(join(dir, 'docs', 'buildroom'), join(dir, 'docs', 'buildroom.old'));
    renameSync(join(dir, 'docs', 'buildroom.new'), join(dir, 'docs', 'buildroom'));
    expect((await get('/docs/buildroom/')).body).toBe('v2');
  });
});
