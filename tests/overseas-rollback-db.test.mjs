// CLOUD16 rollback SQL against a fresh synthetic PostgreSQL (docs/overseas-company-plan.md §5): restores the CLOUD15 lists
// from the exact CLOUD16 state, and refuses while a live article version, an unexpired AI draft or an editor draft of a
// non-withdrawn issue still cites an overseas host. The cloud-only guards (postgres role, project identity, migration head,
// schema_migrations record) are stripped; everything else runs as generated, including the writer locks.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { MainOwnedP4Postgres } from '../scripts/test-main-p4-integration.mjs';
import { generate } from '../scripts/tools/overseas-source-hosts.mjs';

const apply = readFileSync(new URL('../supabase/cloud/real-intake-dev/apply.sql', import.meta.url), 'utf8');
const between = (text, start, end) => { const a = text.indexOf(start); const b = text.indexOf(end, a); assert.ok(a >= 0 && b > a, start); return text.slice(a, b + end.length); };
const arr = list => `array[${list.map(h => `'${h}'`).join(',')}]`;

test('CLOUD16 rollback: clean restore, and refusal for live article, AI draft and editor draft sources', { timeout: 120_000 }, async () => {
  const out = generate(), real = JSON.parse(readFileSync(new URL('../data/real-source-hosts.json', import.meta.url), 'utf8'));
  const before = [...real.hosts, ...real.reportHosts];
  const body = out.rollback.split('\n').filter(line => !/current_user<>'postgres'|environment_identity|schema_migrations/.test(line)).join('\n');
  const db = new MainOwnedP4Postgres('COLLECTOR_DB_CAPTURE_V1', 'workers/collectors/sql/collector_db_capture_v1.sql');
  try {
    await db.start();
    db.ownerSql(`create schema private;
      create table private.real_mode(id int primary key, allowed_source_hosts text[] not null, official_source_hosts text[] not null);
      create table private.issues(id uuid primary key, publication_state text not null);
      create table private.article_versions(id uuid primary key, issue_id uuid not null, public_body jsonb not null);
      create table private.ai_draft_origin(issue_id uuid not null, sources jsonb not null, expires_at timestamptz not null);
      create table private.editor_drafts(issue_id uuid primary key, content jsonb not null);
      ${between(apply, 'create function private.real_source_url_ok(p_url text)', 'end$$;')}
      ${between(apply, 'create function private.real_source_host(p_url text)', '$f$;')}`);
    const reset = () => db.ownerSql(`truncate private.real_mode, private.issues, private.article_versions, private.ai_draft_origin, private.editor_drafts;
      insert into private.real_mode values (1, ${arr(out.allowed)}, ${arr(out.official)});
      insert into private.issues values ('00000000-0000-4000-8000-000000000001','DRAFT'), ('00000000-0000-4000-8000-000000000002','WITHDRAWN');`);
    // The harness exposes the SQLSTATE only: P0001 is a raised guard. Each case fills exactly one store, so the branch is known.
    const run = () => { try { db.ownerSql(body); return 'OK'; } catch (error) { return error.sqlState === 'P0001' ? 'GUARD' : 'OTHER:' + error.sqlState; } };
    const allowedNow = () => db.ownerSql("select array_to_string(allowed_source_hosts,',') from private.real_mode").trim();
    const ov = `https://${out.overseas[0]}/news/1`, src = `'[{"url":"${ov}","name":"x","role":"PRIMARY"}]'::jsonb`;

    reset();
    // A withdrawn issue citing an overseas host does not block.
    db.ownerSql(`insert into private.article_versions values (gen_random_uuid(),'00000000-0000-4000-8000-000000000002', jsonb_build_object('sources', ${src}));`);
    assert.equal(run(), 'OK');
    assert.equal(allowedNow(), before.join(','));

    for (const [setup, code] of [
      [`insert into private.article_versions values (gen_random_uuid(),'00000000-0000-4000-8000-000000000001', jsonb_build_object('sources', ${src}));`, 'GUARD'],
      [`insert into private.ai_draft_origin values ('00000000-0000-4000-8000-000000000001', ${src}, now() + interval '1 day');`, 'GUARD'],
      [`insert into private.editor_drafts values ('00000000-0000-4000-8000-000000000001', jsonb_build_object('sources', ${src}));`, 'GUARD']]) {
      reset(); db.ownerSql(setup);
      assert.equal(run(), code);
      assert.equal(allowedNow(), out.allowed.join(','), 'nothing changed');
    }
    // An expired AI draft no longer blocks.
    reset(); db.ownerSql(`insert into private.ai_draft_origin values ('00000000-0000-4000-8000-000000000001', ${src}, now() - interval '1 day');`);
    assert.equal(run(), 'OK');
    // Not from the exact CLOUD16 state: refused before any change.
    reset(); db.ownerSql(`update private.real_mode set allowed_source_hosts=${arr(before)}, official_source_hosts=${arr(real.hosts)};`);
    assert.equal(run(), 'GUARD');
    assert.equal(allowedNow(), before.join(','), 'left as it was');

    // The CLOUD16 forward SQL as generated (cloud-only identity/migration guards stripped): from the CLOUD15 state it
    // applies; a report host already official, or any other pre-state, is refused before any change.
    const forward = out.cloud.split('\n').filter(line => !/current_user<>'postgres'|environment_identity|schema_migrations/.test(line)).join('\n');
    const runForward = () => { try { db.ownerSql(forward); return 'OK'; } catch (error) { return error.sqlState === 'P0001' ? 'GUARD' : 'OTHER:' + error.sqlState; } };
    db.ownerSql(`update private.real_mode set allowed_source_hosts=${arr(before)}, official_source_hosts=${arr(real.hosts)};`);
    assert.equal(runForward(), 'OK');
    assert.equal(allowedNow(), out.allowed.join(','));
    assert.equal(db.ownerSql("select array_to_string(official_source_hosts,',') from private.real_mode").trim(), out.official.join(','));
    assert.equal(runForward(), 'GUARD', 'a second run stops at the pre-state guard');
    db.ownerSql(`update private.real_mode set allowed_source_hosts=${arr(before)}, official_source_hosts=${arr([...real.hosts.slice(0, -1), real.reportHosts[0]])};`);
    assert.equal(runForward(), 'GUARD', 'the CLOUD15 fingerprint no longer matches');
  } finally { await db.close(); }
});

test('CLOUD17 (US government hosts): forward from CLOUD16, rollback refused while a draft cites a government host', { timeout: 120_000 }, async () => {
  const { generate: gov } = await import('../scripts/tools/gov-source-hosts.mjs');
  const out = gov(), strip = sql => sql.split('\n').filter(line => !/current_user<>'postgres'|environment_identity|schema_migrations/.test(line)).join('\n');
  const db = new MainOwnedP4Postgres('COLLECTOR_DB_CAPTURE_V1', 'workers/collectors/sql/collector_db_capture_v1.sql');
  try {
    await db.start();
    db.ownerSql(`create schema private;
      create table private.real_mode(id int primary key, allowed_source_hosts text[] not null, official_source_hosts text[] not null);
      create table private.issues(id uuid primary key, publication_state text not null);
      create table private.article_versions(id uuid primary key, issue_id uuid not null, public_body jsonb not null);
      create table private.ai_draft_origin(issue_id uuid not null, sources jsonb not null, expires_at timestamptz not null);
      create table private.editor_drafts(issue_id uuid primary key, content jsonb not null);
      ${between(apply, 'create function private.real_source_url_ok(p_url text)', 'end$$;')}
      ${between(apply, 'create function private.real_source_host(p_url text)', '$f$;')}
      insert into private.real_mode values (1, ${arr(out.before.allowed)}, ${arr(out.before.official)});
      insert into private.issues values ('00000000-0000-4000-8000-000000000001','DRAFT');`);
    const run = sql => { try { db.ownerSql(strip(sql)); return 'OK'; } catch (error) { return error.sqlState === 'P0001' ? 'GUARD' : 'OTHER:' + error.sqlState; } };
    const allowedNow = () => db.ownerSql("select array_to_string(allowed_source_hosts,',') from private.real_mode").trim();
    assert.equal(run(out.cloud), 'OK');
    assert.equal(allowedNow(), out.allowed.join(','));
    assert.equal(run(out.cloud), 'GUARD', 'a second run stops at the pre-state guard');
    db.ownerSql(`insert into private.editor_drafts values ('00000000-0000-4000-8000-000000000001', jsonb_build_object('sources', '[{"url":"https://${out.govHosts[0]}/x","name":"g","role":"PRIMARY"}]'::jsonb));`);
    assert.equal(run(out.rollback), 'GUARD');
    assert.equal(allowedNow(), out.allowed.join(','), 'nothing changed');
    db.ownerSql('delete from private.editor_drafts;');
    assert.equal(run(out.rollback), 'OK');
    assert.equal(allowedNow(), out.before.allowed.join(','));
  } finally { await db.close(); }
});

test('CLOUD18 (SEC EDGAR host): forward from CLOUD17, rollback refused while a draft cites www.sec.gov', { timeout: 120_000 }, async () => {
  const { generate: sec } = await import('../scripts/tools/sec-source-hosts.mjs');
  const out = sec(), strip = sql => sql.split('\n').filter(line => !/current_user<>'postgres'|environment_identity|schema_migrations/.test(line)).join('\n');
  const db = new MainOwnedP4Postgres('COLLECTOR_DB_CAPTURE_V1', 'workers/collectors/sql/collector_db_capture_v1.sql');
  try {
    await db.start();
    db.ownerSql(`create schema private;
      create table private.real_mode(id int primary key, allowed_source_hosts text[] not null, official_source_hosts text[] not null);
      create table private.issues(id uuid primary key, publication_state text not null);
      create table private.article_versions(id uuid primary key, issue_id uuid not null, public_body jsonb not null);
      create table private.ai_draft_origin(issue_id uuid not null, sources jsonb not null, expires_at timestamptz not null);
      create table private.editor_drafts(issue_id uuid primary key, content jsonb not null);
      ${between(apply, 'create function private.real_source_url_ok(p_url text)', 'end$$;')}
      ${between(apply, 'create function private.real_source_host(p_url text)', '$f$;')}
      insert into private.real_mode values (1, ${arr(out.before.allowed)}, ${arr(out.before.official)});
      insert into private.issues values ('00000000-0000-4000-8000-000000000001','DRAFT');`);
    const run = sql => { try { db.ownerSql(strip(sql)); return 'OK'; } catch (error) { return error.sqlState === 'P0001' ? 'GUARD' : 'OTHER:' + error.sqlState; } };
    const allowedNow = () => db.ownerSql("select array_to_string(allowed_source_hosts,',') from private.real_mode").trim();
    assert.equal(run(out.cloud), 'OK');
    assert.equal(allowedNow(), out.allowed.join(','));
    assert.equal(run(out.cloud), 'GUARD', 'a second run stops at the pre-state guard');
    db.ownerSql(`insert into private.ai_draft_origin values ('00000000-0000-4000-8000-000000000001', '[{"url":"https://www.sec.gov/Archives/edgar/data/2488/000000248826000188/q32026991.htm","name":"SEC","role":"PRIMARY"}]'::jsonb, now() + interval '1 day');`);
    assert.equal(run(out.rollback), 'GUARD');
    assert.equal(allowedNow(), out.allowed.join(','), 'nothing changed');
    db.ownerSql('delete from private.ai_draft_origin;');
    assert.equal(run(out.rollback), 'OK');
    assert.equal(allowedNow(), out.before.allowed.join(','));
  } finally { await db.close(); }
});

test('CLOUD19 (Federal Register host): forward from CLOUD18, rollback refused while a draft cites www.federalregister.gov', { timeout: 120_000 }, async () => {
  const { generate: sec } = await import('../scripts/tools/fr-source-hosts.mjs');
  const out = sec(), strip = sql => sql.split('\n').filter(line => !/current_user<>'postgres'|environment_identity|schema_migrations/.test(line)).join('\n');
  const db = new MainOwnedP4Postgres('COLLECTOR_DB_CAPTURE_V1', 'workers/collectors/sql/collector_db_capture_v1.sql');
  try {
    await db.start();
    db.ownerSql(`create schema private;
      create table private.real_mode(id int primary key, allowed_source_hosts text[] not null, official_source_hosts text[] not null);
      create table private.issues(id uuid primary key, publication_state text not null);
      create table private.article_versions(id uuid primary key, issue_id uuid not null, public_body jsonb not null);
      create table private.ai_draft_origin(issue_id uuid not null, sources jsonb not null, expires_at timestamptz not null);
      create table private.editor_drafts(issue_id uuid primary key, content jsonb not null);
      ${between(apply, 'create function private.real_source_url_ok(p_url text)', 'end$$;')}
      ${between(apply, 'create function private.real_source_host(p_url text)', '$f$;')}
      insert into private.real_mode values (1, ${arr(out.before.allowed)}, ${arr(out.before.official)});
      insert into private.issues values ('00000000-0000-4000-8000-000000000001','DRAFT');`);
    const run = sql => { try { db.ownerSql(strip(sql)); return 'OK'; } catch (error) { return error.sqlState === 'P0001' ? 'GUARD' : 'OTHER:' + error.sqlState; } };
    const allowedNow = () => db.ownerSql("select array_to_string(allowed_source_hosts,',') from private.real_mode").trim();
    assert.equal(run(out.cloud), 'OK');
    assert.equal(allowedNow(), out.allowed.join(','));
    assert.equal(run(out.cloud), 'GUARD', 'a second run stops at the pre-state guard');
    db.ownerSql(`insert into private.ai_draft_origin values ('00000000-0000-4000-8000-000000000001', '[{"url":"https://www.federalregister.gov/documents/full_text/html/2026/11/25/2026-23999.html","name":"FR","role":"PRIMARY"}]'::jsonb, now() + interval '1 day');`);
    assert.equal(run(out.rollback), 'GUARD');
    assert.equal(allowedNow(), out.allowed.join(','), 'nothing changed');
    db.ownerSql('delete from private.ai_draft_origin;');
    assert.equal(run(out.rollback), 'OK');
    assert.equal(allowedNow(), out.before.allowed.join(','));
  } finally { await db.close(); }
});

test('CLOUD20 (news outlet hosts): forward from CLOUD19 (allowed only), rollback refused while a draft cites an outlet', { timeout: 120_000 }, async () => {
  const { generate: sec } = await import('../scripts/tools/news-source-hosts.mjs');
  const out = sec(), strip = sql => sql.split('\n').filter(line => !/current_user<>'postgres'|environment_identity|schema_migrations/.test(line)).join('\n');
  const db = new MainOwnedP4Postgres('COLLECTOR_DB_CAPTURE_V1', 'workers/collectors/sql/collector_db_capture_v1.sql');
  try {
    await db.start();
    db.ownerSql(`create schema private;
      create table private.real_mode(id int primary key, allowed_source_hosts text[] not null, official_source_hosts text[] not null);
      create table private.issues(id uuid primary key, publication_state text not null);
      create table private.article_versions(id uuid primary key, issue_id uuid not null, public_body jsonb not null);
      create table private.ai_draft_origin(issue_id uuid not null, sources jsonb not null, expires_at timestamptz not null);
      create table private.editor_drafts(issue_id uuid primary key, content jsonb not null);
      ${between(apply, 'create function private.real_source_url_ok(p_url text)', 'end$$;')}
      ${between(apply, 'create function private.real_source_host(p_url text)', '$f$;')}
      insert into private.real_mode values (1, ${arr(out.before.allowed)}, ${arr(out.before.official)});
      insert into private.issues values ('00000000-0000-4000-8000-000000000001','DRAFT');`);
    const run = sql => { try { db.ownerSql(strip(sql)); return 'OK'; } catch (error) { return error.sqlState === 'P0001' ? 'GUARD' : 'OTHER:' + error.sqlState; } };
    const allowedNow = () => db.ownerSql("select array_to_string(allowed_source_hosts,',') from private.real_mode").trim();
    assert.equal(run(out.cloud), 'OK');
    assert.equal(allowedNow(), out.allowed.join(','));
    assert.equal(db.ownerSql("select array_to_string(official_source_hosts,',') from private.real_mode").trim(), out.before.official.join(','), 'official list unchanged');
    assert.equal(run(out.cloud), 'GUARD', 'a second run stops at the pre-state guard');
    db.ownerSql(`insert into private.ai_draft_origin values ('00000000-0000-4000-8000-000000000001', '[{"url":"https://www.yna.co.kr/view/AKR1","name":"FR","role":"PRIMARY"}]'::jsonb, now() + interval '1 day');`);
    assert.equal(run(out.rollback), 'GUARD');
    assert.equal(allowedNow(), out.allowed.join(','), 'nothing changed');
    db.ownerSql('delete from private.ai_draft_origin;');
    assert.equal(run(out.rollback), 'OK');
    assert.equal(allowedNow(), out.before.allowed.join(','));
  } finally { await db.close(); }
});

test('CLOUD21 (broker report hosts): forward from CLOUD20 (allowed only), rollback refused while a draft cites one', { timeout: 120_000 }, async () => {
  const { generate: sec } = await import('../scripts/tools/report-extra-hosts.mjs');
  const out = sec(), strip = sql => sql.split('\n').filter(line => !/current_user<>'postgres'|environment_identity|schema_migrations/.test(line)).join('\n');
  const db = new MainOwnedP4Postgres('COLLECTOR_DB_CAPTURE_V1', 'workers/collectors/sql/collector_db_capture_v1.sql');
  try {
    await db.start();
    db.ownerSql(`create schema private;
      create table private.real_mode(id int primary key, allowed_source_hosts text[] not null, official_source_hosts text[] not null);
      create table private.issues(id uuid primary key, publication_state text not null);
      create table private.article_versions(id uuid primary key, issue_id uuid not null, public_body jsonb not null);
      create table private.ai_draft_origin(issue_id uuid not null, sources jsonb not null, expires_at timestamptz not null);
      create table private.editor_drafts(issue_id uuid primary key, content jsonb not null);
      ${between(apply, 'create function private.real_source_url_ok(p_url text)', 'end$$;')}
      ${between(apply, 'create function private.real_source_host(p_url text)', '$f$;')}
      insert into private.real_mode values (1, ${arr(out.before.allowed)}, ${arr(out.before.official)});
      insert into private.issues values ('00000000-0000-4000-8000-000000000001','DRAFT');`);
    const run = sql => { try { db.ownerSql(strip(sql)); return 'OK'; } catch (error) { return error.sqlState === 'P0001' ? 'GUARD' : 'OTHER:' + error.sqlState; } };
    const allowedNow = () => db.ownerSql("select array_to_string(allowed_source_hosts,',') from private.real_mode").trim();
    assert.equal(run(out.cloud), 'OK');
    assert.equal(allowedNow(), out.allowed.join(','));
    assert.equal(db.ownerSql("select array_to_string(official_source_hosts,',') from private.real_mode").trim(), out.before.official.join(','), 'official list unchanged');
    assert.equal(run(out.cloud), 'GUARD', 'a second run stops at the pre-state guard');
    db.ownerSql(`insert into private.ai_draft_origin values ('00000000-0000-4000-8000-000000000001', '[{"url":"https://www.eugenefn.com/common/files/amail/x.pdf","name":"FR","role":"PRIMARY"}]'::jsonb, now() + interval '1 day');`);
    assert.equal(run(out.rollback), 'GUARD');
    assert.equal(allowedNow(), out.allowed.join(','), 'nothing changed');
    db.ownerSql('delete from private.ai_draft_origin;');
    assert.equal(run(out.rollback), 'OK');
    assert.equal(allowedNow(), out.before.allowed.join(','));
  } finally { await db.close(); }
});
