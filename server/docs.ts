import { createReadStream, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db } from './db';
import { can, type Who } from './permissions';

/**
 * Project docs sites: a static folder per site, `<docsDir>/<slug>/`, served at `/docs/<slug>/...` to signed-in people
 * who can see a project that lists the slug in its settings (projects.docs_json). Built elsewhere (Sphinx) and copied
 * in over ssh; read per request, so `rsync --delay-updates` or a folder rename replaces a site live.
 */
export const DOCS_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Sphinx's own pages use inline scripts and styles (theme switches, search); the site is the team's own build. */
export const DOCS_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
  + "img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.eot': 'application/vnd.ms-fontobject', '.map': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8', '.pdf': 'application/pdf', '.inv': 'application/octet-stream',
};

/** Whether `user` may read the site `slug`: they can see at least one project that links it. */
export function canReadDocs(db: Db, user: Who, slug: string): boolean {
  const rows = db.prepare("SELECT p.id FROM projects p, json_each(p.docs_json) d WHERE json_extract(d.value, '$.slug')=?").all(slug) as { id: string }[];
  return rows.some((r) => can(db, user, 'project.view', r.id));
}

/** The file for a request path under the site root, or null (outside the root, hidden, missing). A folder gives its index.html. */
export function docsFile(root: string, rest: string): string | null {
  let rel: string;
  try { rel = decodeURIComponent(rest); } catch { return null; }
  if (rel.includes('\0') || rel.split(/[\\/]/).some((p) => p === '..' || p.startsWith('.'))) return null;
  const base = resolve(root);
  let file = resolve(base, rel);
  if (file !== base && !file.startsWith(base + sep)) return null;
  try {
    if (statSync(file).isDirectory()) file = join(file, 'index.html');
    return statSync(file).isFile() ? file : null;
  } catch { return null; }
}

export function registerDocsRoutes(app: FastifyInstance, deps: { db: Db; dir: string; viewer: (req: FastifyRequest) => Who | 'guest' | null }) {
  const { db, dir, viewer } = deps;
  const notFound = { error: 'not_found' };
  app.get('/docs/:slug', async (req, reply) => reply.redirect(`/docs/${encodeURIComponent((req.params as { slug: string }).slug)}/`));
  app.get('/docs/:slug/*', async (req, reply) => {
    const { slug, '*': rest } = req.params as { slug: string; '*': string };
    const user = viewer(req);
    // Not signed in (no Tailscale identity either): the app's sign-in page, which comes back here.
    if (!user) return reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);
    if (user === 'guest' || !DOCS_SLUG.test(slug) || !canReadDocs(db, user, slug)) return reply.code(404).send(notFound);
    const file = docsFile(join(dir, slug), rest);
    if (!file) return reply.code(404).send(notFound);
    // A folder asked for without its slash gets one, so the page's relative links resolve.
    if (rest && !rest.endsWith('/') && file.endsWith(`${sep}index.html`) && !rest.endsWith('index.html')) return reply.redirect(`/docs/${slug}/${rest}/`);
    const st = statSync(file);
    const modified = new Date(Math.floor(st.mtimeMs / 1000) * 1000);
    reply.header('cache-control', 'private, no-cache').header('last-modified', modified.toUTCString()).header('x-content-type-options', 'nosniff');
    const since = Date.parse(String(req.headers['if-modified-since'] ?? ''));
    if (!Number.isNaN(since) && modified.getTime() <= since) return reply.code(304).send();
    return reply.type(MIME[extname(file).toLowerCase()] ?? 'application/octet-stream').header('content-length', st.size).send(createReadStream(file));
  });
}
