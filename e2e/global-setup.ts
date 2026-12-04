import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { E2E_DB } from '../playwright.config';

// Every e2e run begins with an empty database: the webServer command in playwright.config.ts removes the old one
// before it starts the server. This only makes sure the folders exist.
export default function globalSetup() {
  mkdirSync(dirname(E2E_DB), { recursive: true });
}
