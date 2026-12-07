import { createPool } from './pool.js';
import { isUuid } from '../services/core.js';
import { seedContentLibrary } from '../services/content-library.js';

const actorId = process.argv[2];
if (!actorId || !isUuid(actorId)) {
  console.error('Usage: npm run seed:content -w @docfix/api -- <staff-user-uuid>');
  process.exit(1);
}
const db = createPool();
try {
  console.log(await seedContentLibrary(db, actorId));
} finally {
  await db.end();
}
