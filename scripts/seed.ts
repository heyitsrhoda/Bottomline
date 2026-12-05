// npm run seed — replaces everything in the database with the demo data from db/seed.sql.
import { connect, persist, wipe, close, dbName } from '../server/db.ts';
import { seed } from '../server/seed.ts';

await connect();
await wipe();
const db = seed();
await persist(db);
await close();
console.log(`Seeded “${dbName()}”: ${db.customers.length} customers, ${db.invoices.length} invoices, ${db.mandates.length} mandates, ${db.audit_log.length} audit entries.`);
