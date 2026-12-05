// npm run seed — replaces everything in the database with fresh demo data.
import { connect, persist, close, dbName } from '../server/db.ts';
import { seed } from '../server/seed.ts';
import { env } from '../server/services.ts';

const db = await connect();
Object.assign(db, seed({ demoEmail: env.demoEmail, demoPhone: env.demoPhone, publicUrl: env.publicUrl, timeZone: env.timeZone }));
await persist(db);
await close();
console.log(`Seeded “${dbName()}”: ${db.clients.length} clients, ${db.invoices.length} invoices, ${db.payments.length} payments, ${db.perks.length} perks.`);
