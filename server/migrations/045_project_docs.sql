-- Docs sites a project links (server/docs.ts): [{slug, title}], served from <docs dir>/<slug>/ at /docs/<slug>/.
ALTER TABLE projects ADD COLUMN docs_json TEXT NOT NULL DEFAULT '[]';
