import { afterAll } from 'vitest';
import { closeDb } from './db.js';

// Release native SQLite callbacks before Vitest disposes each worker context.
afterAll(() => closeDb());
