// Load the construction mock data into MongoDB.
//   npm i mongodb
//   MONGODB_URI="mongodb+srv://..." node db/mock/load-mongo.mjs
// Wipes and reloads these collections in the database named by MONGODB_DB (default "bottomline").
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import mongodb from 'mongodb';
const { MongoClient } = mongodb;
const { EJSON } = mongodb.BSON;

const here = dirname(fileURLToPath(import.meta.url));
const uri = process.env.MONGODB_URI;
if (!uri) throw new Error('Set MONGODB_URI');
const collections = ['customers', 'invoices', 'tiers', 'perks', 'policy', 'news_flags', 'assessments', 'mandates', 'attack_scripts'];

const client = new MongoClient(uri);
await client.connect();
const db = client.db(process.env.MONGODB_DB || 'bottomline');
for (const name of collections) {
  const docs = EJSON.parse(readFileSync(join(here, `${name}.json`), 'utf8'));
  await db.collection(name).deleteMany({});
  if (docs.length) await db.collection(name).insertMany(docs);
  console.log(`${name}: ${docs.length}`);
}
await db.collection('invoices').createIndex({ status: 1, due_on: 1 });
await db.collection('invoices').createIndex({ customer_id: 1 });
await client.close();
