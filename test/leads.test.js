import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { runDigest } from '../server/lib/digest.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('dashboard stats are shared across API instances and use the IST calendar day', async () => {
  const clock = () => new Date('2026-12-23T01:00:00.000Z');
  const t = await startTestServer({ clock });
  t.db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)')
    .run('Before IST today', 'before@example.com', 'Hi', '2026-12-22T18:29:59.999Z');
  t.db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)')
    .run('Today', 'today@example.com', 'Hi', '2026-12-22T18:30:00.000Z');
  // Both app instances share the same database, as Lambda workers do in production.
  const otherWorker = await startTestServer({ clock, db: t.db });
  const res = await otherWorker.request('/api/stats');
  assert.deepEqual(res.body, { leadsToday: 1 });
  await otherWorker.close();
  await t.close();
});

test('sales managers only see sales leads while admins still see all leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 2, role: 'admin', team: 'sales' });
  for (const team of ['sales', 'accounts']) {
    t.db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
      .run(team, `${team}@example.com`, 'Hi', team);
  }
  assert.deepEqual((await t.request('/api/leads', { userId: 1 })).body.map((l) => l.team), ['sales']);
  assert.equal((await t.request('/api/leads', { userId: 2 })).body.length, 2);
  await t.close();
});

test('lead list includes owners and note counts without losing leads with no notes', async () => {
  let queryCount = 0;
  const t = await startTestServer({
    dbFacade: (db) => ({
      prepare(sql) {
        queryCount += 1;
        return db.prepare(sql);
      },
    }),
  });
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const lead = t.db.prepare('INSERT INTO leads (name, email, message, owner_id) VALUES (?, ?, ?, ?)')
    .run('With notes', 'notes@example.com', 'Hi', 1).lastInsertRowid;
  t.db.prepare('INSERT INTO leads (name, email, message) VALUES (?, ?, ?)').run('No notes', 'none@example.com', 'Hi');
  t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(lead, 1, 'Follow up', 'Follow up');
  queryCount = 0;
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.body.find((l) => l.name === 'With notes').notes_count, 1);
  assert.equal(res.body.find((l) => l.name === 'With notes').owner_name, 'User 1');
  assert.equal(res.body.find((l) => l.name === 'No notes').notes_count, 0);
  assert.equal(queryCount, 2, 'authorization and list data should take two queries total, independent of lead count');
  await t.close();
});

test('duplicate submission ids create one lead and send one thank-you', async () => {
  const t = await startTestServer();
  const body = { name: 'Retry', email: 'retry@example.com', message: 'Hi', submission_id: 'browser-request-1' };
  const [first, retry] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body }),
    t.request('/api/leads', { method: 'POST', body }),
  ]);
  assert.equal(first.status, 201);
  assert.equal(retry.status, 200);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('migration 004 restores notes skipped by migration 003', async () => {
  const { openDb } = await import('../server/db.js');
  const { readFileSync } = await import('node:fs');
  const db = openDb(':memory:');
  const migrationFile = (name) => readFileSync(new URL(`../server/migrations/${name}`, import.meta.url), 'utf8');
  db.exec(migrationFile('001_init.sql'));
  db.exec(migrationFile('002_notes.sql'));
  db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (1, ?, ?, ?, ?)')
    .run('Writer', 'writer@example.com', 'admin', 'sales');
  const leadId = db.prepare('INSERT INTO leads (name, email, message) VALUES (?, ?, ?)')
    .run('Lead', 'lead@example.com', 'Hi').lastInsertRowid;
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, 1, ?)').run(leadId, 'Legacy text');
  db.exec(migrationFile('003_notes_content.sql'));
  db.exec(migrationFile('004_repair_notes_and_indexes.sql'));
  assert.equal(db.prepare('SELECT content FROM notes WHERE id = 1').get().content, 'Legacy text');
  db.close();
});

test('digest includes leads from the full previous IST day, including late night', async () => {
  const t = await startTestServer();
  for (const [name, created] of [
    ['Late night', '2026-12-22T18:29:59.999Z'],
    ['Start of yesterday', '2026-12-21T18:30:00.000Z'],
    ['Outside yesterday', '2026-12-21T18:29:59.999Z'],
  ]) {
    t.db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)')
      .run(name, `${name.replaceAll(' ', '')}@example.com`, 'Hi', created);
  }
  const result = await runDigest(t.db, { send: async () => {} }, new Date('2026-12-23T03:30:00.000Z'));
  assert.equal(result.date, '2026-12-22');
  assert.deepEqual(result.leads.map((l) => l.name), ['Start of yesterday', 'Late night']);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});
