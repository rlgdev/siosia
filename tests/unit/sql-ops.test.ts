// @vitest-environment node
// Siosia 2.15 operator jobs against the REAL SQL migration in PGlite (OPS-1, V105): pg_cron's run
// history of Siosia's own jobs is purged after a day — once by the migration itself (bounded), then
// daily by siosia_retention — another job's history is left alone, and a missing table or privilege
// never breaks either. SQL only (no engine twin: the demo has no pg_cron).

import { describe, expect, it } from "vitest";
import { createHarness } from "./sql-harness";

/**
 * A stand-in for pg_cron's own tables, made before the migration runs (as on Supabase): Siosia's
 * jobs 1–3, and job 7 that belongs to someone else (a Supabase-managed or operator-added job).
 */
const CRON = `
create schema if not exists cron;
create table if not exists cron.job (jobid bigint primary key, jobname text);
insert into cron.job values (1, 'siosia-sweep'), (2, 'siosia-retention'), (3, 'siosia-push'), (7, 'someone-else');
create table if not exists cron.job_run_details (
  runid bigserial primary key, jobid bigint, command text, status text,
  start_time timestamptz, end_time timestamptz);
insert into cron.job_run_details (jobid, command, status, start_time, end_time)
select 1, 'select public.siosia_sweep()', 'succeeded', now() - make_interval(days => d), now() - make_interval(days => d)
  from generate_series(2, 40) d;
insert into cron.job_run_details (jobid, command, status, start_time, end_time)
values (1, 'old, never ended', 'running', now() - interval '3 days', null),
       (7, 'not ours: old', 'succeeded', now() - interval '9 days', now() - interval '9 days'),
       (1, 'recent', 'succeeded', now() - interval '2 hours', now() - interval '2 hours');
`;

describe("pg_cron run history (OPS-1, V105)", () => {
  it("the migration purges Siosia's history once; siosia_retention keeps a day of it; other jobs' history stays; a refused delete never stops the retention", async () => {
    const h = await createHarness([], { prelude: CRON });
    const left = async () => (await h.admin("select command from cron.job_run_details order by runid")).rows.map((r) => r.command);
    expect(await left()).toEqual(["not ours: old", "recent"]); // the migration ran (twice) and kept the last day

    await h.admin(`insert into cron.job_run_details (jobid, command, status, start_time, end_time)
                   values (3, 'two days old', 'succeeded', now() - interval '2 days', now() - interval '2 days'),
                          (7, 'not ours: two days old', 'succeeded', now() - interval '2 days', now() - interval '2 days'),
                          (2, 'an hour old', 'succeeded', now() - interval '1 hour', now() - interval '1 hour')`);
    await h.admin("select public.siosia_retention()");
    expect(await left()).toEqual(["not ours: old", "recent", "not ours: two days old", "an hour old"]);

    // No privilege on the table (a trigger refuses the delete here): the rest of the retention still runs.
    await h.db.exec(`create function cron.refuse() returns trigger language plpgsql as $$ begin raise exception 'permission denied'; end $$;
                   create trigger refuse before delete on cron.job_run_details for each statement execute function cron.refuse();`);
    await h.admin(`insert into cron.job_run_details (jobid, command, status, start_time, end_time)
                   values (1, 'kept: refused', 'succeeded', now() - interval '5 days', now() - interval '5 days')`);
    await expect(h.admin("select public.siosia_retention()")).resolves.toBeTruthy();
    expect(await left()).toContain("kept: refused");
    await h.db.close();
  }, 120_000);

  it("the migration's purge is bounded (50,000 oldest rows a run); the retention drains the rest", async () => {
    // 40 old Siosia runs in CRON + 99,970 backlog runs after them: the two runs of the migration take
    // 100,000, oldest (lowest runid) first; 10 backlog runs are left.
    const h = await createHarness([], {
      prelude: `${CRON}
insert into cron.job_run_details (jobid, command, status, start_time, end_time)
select 1, 'backlog', 'succeeded', now() - interval '30 days' + make_interval(secs => s), now() - interval '30 days' + make_interval(secs => s)
  from generate_series(1, 99970) s;`
    });
    const backlog = async () => Number((await h.admin("select count(*)::int as n from cron.job_run_details where command = 'backlog'")).rows[0].n);
    expect(await backlog()).toBe(10);
    await h.admin("select public.siosia_retention()");
    expect(await backlog()).toBe(0);
    await h.db.close();
  }, 120_000);

  it("without pg_cron nothing is tried: the migration and the retention run as before", async () => {
    const h = await createHarness([]);
    expect((await h.admin("select to_regclass('cron.job_run_details') as t")).rows[0].t).toBeNull();
    await expect(h.admin("select public.siosia_retention()")).resolves.toBeTruthy();
    await h.db.close();
  }, 120_000);
});
