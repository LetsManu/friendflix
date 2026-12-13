// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import pg from 'pg';
import type { Config } from './config.js';

export type Db = Pick<pg.Pool, 'query'>;

type PoolLimits = Pick<Config, 'DATABASE_URL' | 'DB_CONNECT_TIMEOUT_MS' | 'DB_STATEMENT_TIMEOUT_MS' | 'DB_IDLE_TX_TIMEOUT_MS'>;

/**
 * The pool's options (server.ts). connectionTimeoutMillis bounds the wait for a free connection (a full pool answers an error, not a hang);
 * statement_timeout and idle_in_transaction_session_timeout go to Postgres as startup parameters of every connection, so the server
 * itself cancels a stuck statement or ends a forgotten transaction and the connection comes back. 0 = no limit (pg's and Postgres' own).
 */
export function poolOptions(c: PoolLimits, max = 10): pg.PoolConfig {
  return {
    connectionString: c.DATABASE_URL,
    max,
    connectionTimeoutMillis: c.DB_CONNECT_TIMEOUT_MS,
    ...(c.DB_STATEMENT_TIMEOUT_MS > 0 ? { statement_timeout: c.DB_STATEMENT_TIMEOUT_MS } : {}),
    ...(c.DB_IDLE_TX_TIMEOUT_MS > 0 ? { idle_in_transaction_session_timeout: c.DB_IDLE_TX_TIMEOUT_MS } : {}),
  };
}

type Queryable = Pick<pg.PoolClient, 'query'>;
const canConnect = (db: Db): db is Db & Pick<pg.Pool, 'connect'> => typeof (db as Partial<pg.Pool>).connect === 'function';

/** SET LOCAL statement_timeout for the rest of the transaction on `c` (0 = no limit); set_config takes the value as a parameter. */
export async function setLocalStatementTimeout(c: Queryable, ms: number): Promise<void> {
  await c.query("select set_config('statement_timeout', $1, true)", [String(Math.max(0, Math.round(ms)))]);
}

/**
 * Runs `fn` in one transaction on a connection of its own (rolled back on a throw). With `statementTimeoutMs` its statements may run that
 * long instead of the pool's DB_STATEMENT_TIMEOUT_MS (SET LOCAL: the connection goes back to the pool with the pool's limit).
 */
export async function inTransaction<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>, o: { statementTimeoutMs?: number } = {}): Promise<T> {
  if (!canConnect(db)) throw new Error('inTransaction needs a pool');
  const c = await db.connect();
  try {
    await c.query('begin');
    if (o.statementTimeoutMs !== undefined) await setLocalStatementTimeout(c, o.statementTimeoutMs);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/**
 * One statement of a background job that may legitimately run longer than DB_STATEMENT_TIMEOUT_MS (a library-wide sweep, the daily EPG
 * prune): its own short transaction with DB_LONG_STATEMENT_TIMEOUT_MS. A Db without connect() (a test double) runs it as is.
 */
export async function longQuery<R extends pg.QueryResultRow = pg.QueryResultRow>(
  ctx: { db: Db; cfg: Pick<Config, 'DB_LONG_STATEMENT_TIMEOUT_MS'> }, sql: string, params?: unknown[],
): Promise<pg.QueryResult<R>> {
  if (!canConnect(ctx.db)) return ctx.db.query<R>(sql, params);
  return inTransaction(ctx.db, (c) => c.query<R>(sql, params), { statementTimeoutMs: ctx.cfg.DB_LONG_STATEMENT_TIMEOUT_MS });
}

/** extra time past a probe's bound before an unanswered connection is closed (Postgres itself cancels the statement at the bound) */
export const PROBE_GRACE_MS = 1000;

/**
 * A health / Systemcheck probe query that gives up AND frees its connection within `timeoutMs` (plus PROBE_GRACE_MS when Postgres does not
 * answer at all). A bounded wait alone (Promise.race) leaves the query running on its pooled connection, so every refresh against a
 * stalled database would strand one more; here the probe runs in its own transaction with SET LOCAL statement_timeout = what is left of
 * the bound, so Postgres cancels it and the connection returns to the pool (rolled back, healthy). A server that does not even answer
 * the cancel (hung, network gone) gets its connection closed instead (released with an error: the pool drops it). The wait for a free
 * connection counts against the bound too: a connection that arrives after it is handed back unused. A Db without connect() (a test
 * double) runs the query as is.
 */
export async function probeQuery<R extends pg.QueryResultRow = pg.QueryResultRow>(db: Db, sql: string, params: unknown[] = [], timeoutMs: number): Promise<pg.QueryResult<R>> {
  if (!canConnect(db)) return db.query<R>(sql, params);
  const deadline = Date.now() + timeoutMs;
  const c = await db.connect();
  const left = deadline - Date.now();
  if (left <= 0) {
    c.release();
    throw new Error('probe timeout');
  }
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = (async () => {
    await c.query('begin');
    await setLocalStatementTimeout(c, left);
    const r = await c.query<R>(sql, params);
    await c.query('commit');
    return r;
  })();
  work.catch(() => undefined); // settles after an abandon too (the closed connection rejects it)
  const backstop = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { abandoned = true; reject(new Error('probe timeout')); }, left + PROBE_GRACE_MS);
  });
  let broken = false;
  try {
    return await Promise.race([work, backstop]);
  } catch (e) {
    if (abandoned) broken = true;
    else {
      // the server answered (a cancel at the bound, or any other error): end the transaction; a connection that cannot is dropped
      await c.query('rollback').catch(() => { broken = true; });
    }
    throw e;
  } finally {
    clearTimeout(timer);
    c.release(broken ? new Error('probe connection abandoned') : undefined);
  }
}

export const MIGRATIONS: string[] = [
  // 1: core
  `
  create table users (
    id uuid primary key,
    authentik_sub text unique not null,
    email text,
    name text not null,
    role text not null,
    jellyfin_user_id text not null,
    jellyfin_username text not null,
    jellyfin_pw_enc text not null,
    seerr_user_id integer,
    disabled boolean not null default false,
    created_at timestamptz not null default now()
  );
  create table audit_log (
    id bigserial primary key,
    at timestamptz not null default now(),
    actor uuid,
    action text not null,
    target text,
    meta jsonb not null default '{}'
  );
  create table watchlist (
    user_id uuid not null references users(id) on delete cascade,
    item_id text not null,
    added_at timestamptz not null default now(),
    primary key (user_id, item_id)
  );
  `,
  // 2: invites + devices
  `
  create table invites (
    id uuid primary key,
    token_hash text unique not null,
    role text not null,
    note text,
    expires_at timestamptz not null,
    used_at timestamptz,
    used_by uuid references users(id) on delete set null,
    created_by uuid references users(id) on delete set null,
    authentik_invite text,
    created_at timestamptz not null default now()
  );
  create table devices (
    user_id uuid not null references users(id) on delete cascade,
    device_id text not null,
    label text not null,
    approved boolean not null default false,
    created_at timestamptz not null default now(),
    last_seen timestamptz not null default now(),
    primary key (user_id, device_id)
  );
  `,
  // 3: seerr request mapping + notifications
  `
  create table seerr_requests (
    id bigserial primary key,
    seerr_request_id integer unique not null,
    user_id uuid not null references users(id) on delete cascade,
    media_type text not null,
    tmdb_id integer not null,
    title text not null,
    poster text,
    created_at timestamptz not null default now()
  );
  create table notifications (
    id bigserial primary key,
    user_id uuid references users(id) on delete cascade,
    kind text not null,
    title text not null,
    body text,
    link text,
    dedupe text unique,
    created_at timestamptz not null default now(),
    read_at timestamptz
  );
  create index notifications_user on notifications(user_id, created_at desc);
  `,
  // 4: polls, ratings, series follows
  `
  create table polls (
    id uuid primary key,
    title text not null,
    created_by uuid not null references users(id) on delete cascade,
    closes_at timestamptz not null,
    starts_at timestamptz not null,
    status text not null default 'open',
    winner_option_id bigint,
    room_id text,
    seerr_request_id integer,
    created_at timestamptz not null default now()
  );
  create table poll_options (
    id bigserial primary key,
    poll_id uuid not null references polls(id) on delete cascade,
    jf_item_id text,
    tmdb_id integer,
    media_type text,
    title text not null,
    poster text
  );
  create table poll_votes (
    poll_id uuid not null references polls(id) on delete cascade,
    user_id uuid not null references users(id) on delete cascade,
    option_id bigint not null references poll_options(id) on delete cascade,
    primary key (poll_id, user_id)
  );
  create table ratings (
    user_id uuid not null references users(id) on delete cascade,
    item_id text not null,
    item_name text not null,
    stars smallint not null check (stars between 1 and 5),
    review text,
    created_at timestamptz not null default now(),
    primary key (user_id, item_id)
  );
  create table series_follows (
    user_id uuid not null references users(id) on delete cascade,
    series_id text not null,
    series_name text not null,
    primary key (user_id, series_id)
  );
  `,
  // 5: watch statistics + achievements
  `
  create table play_seconds (
    user_id uuid not null references users(id) on delete cascade,
    item_id text not null,
    day date not null,
    seconds integer not null default 0,
    item_name text not null,
    item_type text,
    series_name text,
    primary key (user_id, item_id, day)
  );
  create table achievements (
    user_id uuid not null references users(id) on delete cascade,
    key text not null,
    earned_at timestamptz not null default now(),
    primary key (user_id, key)
  );
  `,
  // 6: viewing preferences
  `
  create table user_prefs (
    user_id uuid primary key references users(id) on delete cascade,
    data jsonb not null default '{}',
    updated_at timestamptz not null default now()
  );
  `,
  // 7: scene bookmarks, friend recommendations, thumbs
  `
  create table bookmarks (
    id uuid primary key,
    user_id uuid not null references users(id) on delete cascade,
    item_id text not null,
    item_name text not null,
    position_sec integer not null check (position_sec >= 0),
    note text,
    created_at timestamptz not null default now()
  );
  create index bookmarks_user_item on bookmarks(user_id, item_id);
  create table recommendations (
    id bigserial primary key,
    from_user uuid not null references users(id) on delete cascade,
    to_user uuid not null references users(id) on delete cascade,
    item_id text not null,
    item_name text not null,
    note text,
    seen boolean not null default false,
    created_at timestamptz not null default now()
  );
  create index recommendations_to on recommendations(to_user, created_at desc);
  create table thumbs (
    user_id uuid not null references users(id) on delete cascade,
    item_id text not null,
    value smallint not null check (value in (-1, 1)),
    item_name text not null,
    created_at timestamptz not null default now(),
    primary key (user_id, item_id)
  );
  `,
  // 8: per-user read marker for broadcast notifications
  `
  alter table users add column notifications_read_at timestamptz;
  `,
  // 9: atomic first-device auto-approval. Inside plpgsql every statement gets a fresh snapshot, so after the advisory lock
  // (held until the calling statement's implicit transaction ends) the not-exists sees a competitor's committed row.
  `
  create function register_device(p_user uuid, p_dev text, p_label text) returns boolean language plpgsql as $$
  declare v boolean;
  begin
    perform pg_advisory_xact_lock(hashtext(p_user::text));
    insert into devices(user_id, device_id, label, approved)
      select p_user, p_dev, p_label, not exists(select 1 from devices where user_id = p_user and approved)
      on conflict do nothing returning approved into v;
    return v;
  end $$;
  `,
  // preview clips: transcoded once, stored under PREVIEW_DIR
  `
  create table preview_clips (
    item_id text primary key,
    status text not null check (status in ('ok','failed')),
    bytes int,
    error text,
    created_at timestamptz not null default now()
  );
  `,
  // playback health check: last finished report
  `
  create table playback_checks (
    id serial primary key,
    started_at timestamptz not null,
    finished_at timestamptz not null,
    results jsonb not null
  );
  `,
  // preview clips: remember the audio language; drop clips built with random default tracks so the warmer rebuilds them
  `
  alter table preview_clips add column audio_lang text;
  delete from preview_clips;
  `,
  // monthly Seerr request limit per role. seerr_requests.source tells user wishes from admin-approved poll requests (those are not counted);
  // request_reservations holds a slot while Seerr is being called, reserve_request_slot takes it atomically (advisory lock per user).
  `
  create table role_settings (
    role text primary key,
    requests_per_month int check (requests_per_month between 0 and 100),
    updated_at timestamptz not null default now()
  );
  alter table seerr_requests add column source text not null default 'user' check (source in ('user','poll'));
  update seerr_requests set source='poll' where seerr_request_id in (select seerr_request_id from polls where seerr_request_id is not null);
  create index seerr_requests_user_month on seerr_requests(user_id, created_at) where source = 'user';
  create table request_reservations (
    id bigserial primary key,
    user_id uuid not null references users(id) on delete cascade,
    created_at timestamptz not null default now()
  );
  create function reserve_request_slot(p_user uuid, p_limit int) returns bigint language plpgsql as $$
  declare v bigint; n int;
  begin
    perform pg_advisory_xact_lock(hashtext('reqslot:' || p_user::text));
    delete from request_reservations where created_at < now() - interval '5 minutes';
    if p_limit is not null then
      select (select count(*) from seerr_requests where user_id = p_user and source = 'user' and created_at >= date_trunc('month', now()))
           + (select count(*) from request_reservations where user_id = p_user) into n;
      if n >= p_limit then return null; end if;
    end if;
    insert into request_reservations(user_id) values (p_user) returning id into v;
    return v;
  end $$;
  `,
  // admin-editable guest playback: per-role transcoding / max height overrides (null = keep template; max_height 0 = unlimited);
  // app_flags marks one-time startup jobs (reapplyPoliciesOnce).
  `
  alter table role_settings add column transcoding boolean;
  alter table role_settings add column max_height int check (max_height between 0 and 4320);
  create table app_flags (key text primary key, at timestamptz not null default now());
  `,
  // profiles. The owner profile has the same id as its account, so existing progress/token cache/device ids keep working.
  // Watchlist, thumbs and bookmarks become per profile (backfilled with the owner profile); profile_prefs holds per-profile viewing prefs.
  `
  create table profiles (
    id uuid primary key,
    user_id uuid not null references users(id) on delete cascade,
    name text not null check (char_length(name) between 1 and 20),
    avatar text not null default 'red',
    is_owner boolean not null default false,
    pin_hash text,
    jellyfin_user_id text,
    jellyfin_username text,
    jellyfin_pw_enc text,
    created_at timestamptz not null default now(),
    check (is_owner or jellyfin_user_id is not null)
  );
  create unique index profiles_user_name on profiles(user_id, lower(name));
  create unique index profiles_owner on profiles(user_id) where is_owner;
  insert into profiles(id, user_id, name, is_owner) select id, id, coalesce(nullif(btrim(left(name, 20)), ''), 'Profil'), true from users;
  alter table watchlist add column profile_id uuid references profiles(id) on delete cascade;
  update watchlist set profile_id = user_id;
  alter table watchlist alter column profile_id set not null;
  alter table watchlist drop constraint watchlist_pkey, add primary key (profile_id, item_id);
  alter table thumbs add column profile_id uuid references profiles(id) on delete cascade;
  update thumbs set profile_id = user_id;
  alter table thumbs alter column profile_id set not null;
  alter table thumbs drop constraint thumbs_pkey, add primary key (profile_id, item_id);
  alter table bookmarks add column profile_id uuid references profiles(id) on delete cascade;
  update bookmarks set profile_id = user_id;
  alter table bookmarks alter column profile_id set not null;
  create index bookmarks_profile_item on bookmarks(profile_id, item_id);
  create table profile_prefs (
    profile_id uuid primary key references profiles(id) on delete cascade,
    data jsonb not null default '{}',
    updated_at timestamptz not null default now()
  );
  insert into profile_prefs(profile_id, data) select user_id, data from user_prefs;
  create table resume_hidden (
    profile_id uuid not null references profiles(id) on delete cascade,
    item_id text not null,
    hidden_at timestamptz not null default now(),
    primary key (profile_id, item_id)
  );
  `,
  // 16: weekly digest
  `
  create table digests (
    user_id uuid not null references users(id) on delete cascade,
    week date not null,
    sent_at timestamptz not null default now(),
    data jsonb not null,
    primary key (user_id, week)
  );
  create table app_settings (key text primary key, value jsonb not null, updated_at timestamptz not null default now());
  `,
  // 17: shared lists
  `
  create table lists (
    id uuid primary key,
    owner_id uuid not null references users(id) on delete cascade,
    name text not null check (char_length(name) between 1 and 60),
    description text check (char_length(description) <= 280),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );
  create index lists_owner on lists(owner_id);
  create table list_members (
    list_id uuid not null references lists(id) on delete cascade,
    user_id uuid not null references users(id) on delete cascade,
    role text not null check (role in ('editor','viewer')),
    added_at timestamptz not null default now(),
    primary key (list_id, user_id)
  );
  create index list_members_user on list_members(user_id);
  create table list_items (
    list_id uuid not null references lists(id) on delete cascade,
    item_id text not null,
    item_name text not null,
    note text check (char_length(note) <= 140),
    added_by uuid references users(id) on delete set null,
    added_at timestamptz not null default now(),
    primary key (list_id, item_id)
  );
  `,
  // 18: "Erinnere mich" reminders
  `
  create table reminders (
    id bigserial primary key,
    user_id uuid not null references users(id) on delete cascade,
    profile_id uuid references profiles(id) on delete set null,
    kind text not null check (kind in ('tmdb','episode')),
    media_type text check (media_type in ('movie','tv')),
    tmdb_id int,
    jf_item_id text,
    series_id text,
    season int,
    episode int,
    title text not null,
    poster text,
    release_date date,
    created_at timestamptz not null default now(),
    fired_at timestamptz,
    check ((kind='tmdb' and tmdb_id is not null and media_type is not null) or (kind='episode' and jf_item_id is not null))
  );
  create unique index reminders_tmdb on reminders(user_id, media_type, tmdb_id) where kind='tmdb';
  create unique index reminders_ep on reminders(user_id, jf_item_id) where kind='episode';
  create index reminders_open on reminders(kind) where fired_at is null;
  `,
  // 19: Web Push subscriptions (one per browser/device)
  `
  create table push_subscriptions (
    id bigserial primary key,
    user_id uuid not null,
    device_id text not null,
    profile_id uuid not null references profiles(id) on delete cascade,
    endpoint text not null unique check (char_length(endpoint) <= 1024),
    p256dh text not null check (char_length(p256dh) <= 200),
    auth text not null check (char_length(auth) <= 64),
    broadcast boolean not null default false,
    created_at timestamptz not null default now(),
    last_ok_at timestamptz,
    fail_count int not null default 0,
    foreign key (user_id, device_id) references devices(user_id, device_id) on delete cascade
  );
  create index push_subscriptions_user on push_subscriptions(user_id);
  `,
  // 20: offline downloads (licenses per device + shared prepared files)
  `
  alter table role_settings
    add column download boolean,
    add column max_downloads int check (max_downloads between 0 and 200),
    add column download_max_height int check (download_max_height between 0 and 2160),
    add column download_days int check (download_days between 1 and 90);
  create table download_jobs (
    id uuid primary key,
    item_id text not null,
    quality text not null check (quality in ('sd','hd','fhd','original')),
    audio_lang text not null default '',
    -- effective caps the file was prepared with (role height/bitrate clamp); part of the job key so roles with different caps never share a file
    max_height int not null default 0,
    max_bitrate int not null default 0,
    media_source_id text,
    status text not null check (status in ('queued','preparing','ready','failed')),
    seg_done int not null default 0,
    seg_total int,
    init_sha text,
    bytes bigint,
    error text,
    play_session_id text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    last_used_at timestamptz not null default now()
  );
  create unique index download_jobs_key on download_jobs(item_id, quality, audio_lang, max_height, max_bitrate) where status <> 'failed';
  create table downloads (
    id uuid primary key,
    user_id uuid not null,
    device_id text not null,
    profile_id uuid not null references profiles(id) on delete cascade,
    item_id text not null,
    job_id uuid references download_jobs(id) on delete set null,
    quality text not null,
    status text not null check (status in ('pending','fetched','deleted','revoked')),
    created_at timestamptz not null default now(),
    fetched_at timestamptz,
    expires_at timestamptz not null,
    checked_at timestamptz not null default now(),
    progress_at timestamptz,
    subs jsonb not null default '[]',
    meta jsonb not null default '{}',
    foreign key (user_id, device_id) references devices(user_id, device_id) on delete cascade
  );
  create unique index downloads_dev_item on downloads(user_id, device_id, profile_id, item_id) where status in ('pending','fetched');
  create index downloads_user_active on downloads(user_id) where status in ('pending','fetched');
  `,
  // 21: indexes for per-item ratings and per-user thumbs lookups
  `
  create index if not exists ratings_item on ratings(item_id);
  create index if not exists thumbs_user on thumbs(user_id);
  `,
  // 22: library audio/subtitle language index (filled by langindex.ts) and per-profile "dropped" titles
  `
  create table item_langs (
    item_id text primary key,
    type text not null,
    audio text[] not null default '{}',
    subs text[] not null default '{}',
    indexed_at timestamptz not null default now()
  );
  create index item_langs_audio on item_langs using gin(audio);
  create index item_langs_subs on item_langs using gin(subs);
  create table dropped (
    profile_id uuid not null references profiles(id) on delete cascade,
    item_id text not null,
    dropped_at timestamptz not null default now(),
    primary key (profile_id, item_id)
  );
  `,
  // 23: spoiler-gated reactions to watched movies/episodes
  `
  create table reactions (
    user_id uuid not null references users(id) on delete cascade,
    item_id text not null,
    emoji text not null check (emoji in ('like','funny','wow','sad','love')),
    comment text check (char_length(comment) <= 280),
    created_at timestamptz not null default now(),
    primary key (user_id, item_id)
  );
  create index reactions_item on reactions(item_id);
  `,
  // 24: curated ("featured") lists shown on everyone's home page
  `
  alter table lists add column featured_at timestamptz;
  create index lists_featured on lists(featured_at) where featured_at is not null;
  `,
  // 25: reactions belong to a profile (the "watched" gate is per profile); owner profile id = user id
  `
  alter table reactions add column profile_id uuid references profiles(id) on delete cascade;
  update reactions set profile_id = user_id;
  alter table reactions alter column profile_id set not null;
  alter table reactions drop constraint reactions_pkey;
  alter table reactions add primary key (profile_id, item_id);
  `,
  // 26: thumbs get a third value 2 ("Geliebt"); the inline check was auto-named thumbs_value_check, but drop whatever check guards value
  `
  do $$
  declare c record;
  begin
    for c in select conname from pg_constraint
              where conrelid = 'thumbs'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%value%'
    loop
      execute format('alter table thumbs drop constraint %I', c.conname);
    end loop;
  end $$;
  alter table thumbs add constraint thumbs_value_check check (value in (-1, 1, 2));
  `,
  // 27: notifications keep their message keys + params (i18n.ts Text) so the inbox renders them in the reader's language
  `
  alter table notifications add column msg jsonb;
  `,
  // 28: Block 15 Q1: brand hubs (admin-defined tiles on the home page; source = Jellyfin studio | collection | tag | genre)
  `
  create table brand_hubs (
    id uuid primary key default gen_random_uuid(),
    name text not null,
    source_kind text not null check (source_kind in ('studio','collection','tag','genre')),
    source_value text not null,
    accent text,
    image_item_id text,
    image_kind text check (image_kind in ('Primary','Backdrop')),
    sort_order int not null default 0,
    enabled boolean not null default true,
    created_at timestamptz not null default now()
  );
  create index brand_hubs_order on brand_hubs (sort_order, created_at);
  `,
  // 29: per profile + series audio / subtitle language ("anime pack"); null = not chosen, subtitle 'off' = subtitles off
  `
  create table series_langprefs (
    profile_id uuid not null references profiles(id) on delete cascade,
    series_id text not null,
    audio text check (char_length(audio) <= 16),
    subtitle text check (char_length(subtitle) <= 16),
    updated_at timestamptz not null default now(),
    primary key (profile_id, series_id)
  );
  `,
  // 30: friends-only comments on episodes / movies (soft delete; the reader's own watched state decides the spoiler blur)
  `
  create table episode_comments (
    id uuid primary key default gen_random_uuid(),
    item_id text not null,
    profile_id uuid not null references profiles(id) on delete cascade,
    user_id uuid not null references users(id) on delete cascade,
    body text not null check (char_length(body) between 1 and 1000),
    spoiler boolean not null default true,
    created_at timestamptz not null default now(),
    deleted_at timestamptz
  );
  create index episode_comments_item on episode_comments(item_id, created_at desc) where deleted_at is null;
  create index episode_comments_profile on episode_comments(profile_id, created_at);
  `,
  // 31: Block 15 K1: kids profiles (Jellyfin parental cap 0/6/12 on the profile's hidden Jellyfin user), a device that last ran a
  // kids profile stays on it (switching away needs a PIN), onboarding flag: every profile that exists now counts as onboarded
  `
  alter table profiles add column kids boolean not null default false;
  alter table profiles add column kids_max_rating smallint not null default 12 check (kids_max_rating in (0, 6, 12));
  alter table devices add column kids_profile_id uuid references profiles(id) on delete set null;
  insert into profile_prefs(profile_id, data) select id, '{"onboarded": true}'::jsonb from profiles
    on conflict (profile_id) do update set data = profile_prefs.data || '{"onboarded": true}'::jsonb;
  `,
  // 32: Block 17 D1 – "leaving soon" dates set by admins (nothing is deleted on the media server) + quality index (4K / HDR browse filter)
  `
  create table leaving_soon (
    item_id text primary key,
    leaves_at date not null,
    note text,
    set_by uuid references users(id) on delete set null,
    created_at timestamptz not null default now()
  );
  create index leaving_soon_at on leaving_soon(leaves_at);
  create table item_quality (
    item_id text primary key,
    type text not null,
    res text not null,
    hdr text,
    audio text,
    indexed_at timestamptz not null default now()
  );
  create index item_quality_res on item_quality(res);
  `,
  // 33: Block 17 S1: themed lists ("Themenliste": the owner marks a list as editorial, optional emoji + cover colour; featured themed
  // lists are ordered on the home page by featured_pos). Calm mode is a profile pref (profile_prefs.data), no column needed.
  `
  alter table lists add column themed boolean not null default false;
  alter table lists add column emoji text check (emoji is null or char_length(emoji) <= 16);
  alter table lists add column cover_color text check (cover_color is null or cover_color ~ '^#[0-9a-fA-F]{6}$');
  alter table lists add column featured_pos int;
  create index lists_themed on lists(themed) where themed;
  `,
  // 34: per-role bitrate cap for viewers outside the home networks (null = role default)
  `
  alter table role_settings add column remote_max_bitrate int check (remote_max_bitrate between 300000 and 200000000);
  `,
  // 35: Block 22 admin care: streams/transcodes per user, day and device; library hygiene facts + ignored issues; dismissed
  // health banner issues per admin (until the issue's level or reason changes)
  `
  create table play_daily (
    user_id uuid not null references users(id) on delete cascade,
    day date not null,
    device_id text not null default '',
    streams int not null default 0,
    transcodes int not null default 0,
    reasons jsonb not null default '{}',
    primary key (user_id, day, device_id)
  );
  create index play_daily_day on play_daily(day);
  create table hygiene_items (
    item_id text primary key,
    type text not null check (type in ('Movie','Series','Episode')),
    name text not null,
    series_id text,
    series_name text,
    year int,
    facts jsonb not null,
    issues text[] not null default '{}',
    ids_key text,
    title_key text,
    episode_key text,
    scanned_at timestamptz not null default now()
  );
  create index hygiene_items_issues on hygiene_items using gin(issues);
  create index hygiene_items_type on hygiene_items(type);
  create index hygiene_items_series on hygiene_items(series_id) where series_id is not null;
  create index hygiene_items_ids on hygiene_items(ids_key) where ids_key is not null;
  create index hygiene_items_title on hygiene_items(title_key) where title_key is not null;
  create index hygiene_items_episode on hygiene_items(episode_key) where episode_key is not null;
  create table hygiene_ignored (
    item_id text not null,
    code text not null,
    by_user uuid references users(id) on delete set null,
    at timestamptz not null default now(),
    primary key (item_id, code)
  );
  create table health_dismissals (
    user_id uuid not null references users(id) on delete cascade,
    issue_id text not null,
    fp text not null,
    at timestamptz not null default now(),
    primary key (user_id, issue_id)
  );
  `,
  // 36: player start-time measurements (playtiming.ts): anonymous on purpose (no user / profile / item / address), kept 14 days
  `
  create table playback_timings (
    id bigserial primary key,
    created_at timestamptz not null default now(),
    home boolean not null,
    device text not null check (device in ('phone','pc','tv')),
    mode text check (mode in ('direct','hls')),
    quality_switch boolean not null default false,
    bitrate int,
    target_duration real,
    info_ms int,
    manifest_ms int,
    first_frag_ms int,
    first_frag_bytes int,
    first_frag_dl_ms int,
    first_frame_ms int,
    seeks int not null default 0,
    seek_median_ms int,
    seek_max_ms int,
    stalls int not null default 0,
    stall_ms int not null default 0,
    effective_type text
  );
  create index playback_timings_created on playback_timings(created_at);
  `,
  // 37: Block 23 user management (access expiry, per-user limits, approval queue, multi-use invites)
  `
  alter table users
    add column access_until timestamptz,
    add column expiry_notified_at timestamptz,
    add column locked_reason text,
    add column deletion_at timestamptz,
    add column avatar text;
  create table user_limits (
    user_id uuid primary key references users(id) on delete cascade,
    max_streams int,
    remote_bitrate int,
    max_downloads int,
    download_max_height int,
    requests_per_month int,
    updated_at timestamptz default now()
  );
  create table approval_requests (
    id uuid primary key,
    authentik_sub text unique not null,
    email text,
    name text not null,
    requested_at timestamptz default now(),
    notified_at timestamptz,
    rejected_at timestamptz,
    reject_message text
  );
  alter table invites
    add column max_uses int not null default 1,
    add column uses int not null default 0,
    add column access_days int;
  create table invite_uses (
    invite_id uuid references invites(id) on delete cascade,
    user_id uuid references users(id) on delete cascade,
    at timestamptz default now(),
    primary key (invite_id, user_id)
  );
  update invites set uses = 1 where used_at is not null;
  insert into invite_uses(invite_id, user_id, at)
    select id, used_by, used_at from invites where used_by is not null;
  `,
  // 38: Block 23 phase 2 account deletion: the tombstone of a claimed deletion (snapshot for the later steps; no FK, the users row
  // is deleted in step 4; the personal fields are nulled when finished, the pseudonym stays for the audit views) + due lookup
  `
  create table account_deletions (
    user_id uuid primary key,
    pseudonym text not null,
    step int not null default 0,
    authentik_sub text,
    jellyfin_ids text[],
    seerr_user_id int,
    name text,
    email text,
    started_at timestamptz not null default now(),
    finished_at timestamptz,
    last_error text,
    failed_step int
  );
  create index account_deletions_sub on account_deletions(authentik_sub) where finished_at is null;
  create index users_deletion_at on users(deletion_at) where deletion_at is not null;
  `,
  // 39: Block 25 settings store. settings holds admin/wizard-set config keys (plain JSON value, or an AES-256-GCM blob for secrets);
  // settings_meta.rev is bumped by every write so instances reload. An install with users counts as set up (never sees the wizard).
  // The data-source keys move over from app_settings unchanged (same APP_ENC_KEY, same blob format); a malformed row (no string enc)
  // is dropped instead of failing the migration.
  `
  create table settings (
    key text primary key,
    value jsonb,
    enc text,
    last4 text,
    updated_at timestamptz not null default now(),
    updated_by uuid references users(id) on delete set null,
    check ((value is null) <> (enc is null))
  );
  create table settings_meta (
    id int primary key check (id = 1),
    rev bigint not null default 0,
    setup_completed_at timestamptz,
    setup_code_hash text,
    setup_code_expires_at timestamptz,
    setup_code_failures int not null default 0
  );
  insert into settings_meta(id, setup_completed_at)
    select 1, case when exists (select 1 from users) then now() end;
  insert into settings(key, enc, last4, updated_at)
    select case key when 'source.tmdb' then 'TMDB_API_KEY' else 'OMDB_API_KEY' end, value->>'enc', value->>'last4', updated_at
    from app_settings where key in ('source.tmdb','source.omdb') and value ? 'enc' and jsonb_typeof(value->'enc') = 'string';
  delete from app_settings where key in ('source.tmdb','source.omdb');
  `,
  // 40: Block 25b. An install that got migration 39 while it had no users yet, and its first users afterwards (before the setup wizard
  // existed), counts as set up as well: it must never fall into setup mode. An empty install stays in setup.
  `
  update settings_meta set setup_completed_at = now() where setup_completed_at is null and exists (select 1 from users);
  `,
  // 41: R1 recommendation index (reco/indexJob.ts): library metadata features per film / series, IDF weights and numeric statistics.
  // Library facts only (no user data, no paths or URLs); rebuilt from the media server, so it can always be dropped and refilled.
  `
  create table item_features (
    item_id text primary key,
    type text not null check (type in ('Movie','Series')),
    genres text[] not null default '{}',
    tags text[] not null default '{}',
    studios text[] not null default '{}',
    people text[] not null default '{}',
    year int,
    runtime_min int,
    community_rating real,
    critic_rating real,
    original_language text,
    countries text[] not null default '{}',
    collection_id text,
    series_status text check (series_status in ('continuing','ended')),
    overview_terms jsonb not null default '{}',
    updated_at timestamptz not null default now()
  );
  create index item_features_collection on item_features(collection_id) where collection_id is not null;
  create index item_features_genres on item_features using gin(genres);
  create table item_feature_idf (
    kind text not null check (kind in ('genre','tag','studio','person','term')),
    value text not null,
    df int not null,
    idf real not null,
    seen_at timestamptz not null default now(),
    primary key (kind, value)
  );
  create table item_feature_stats (
    name text primary key,
    mean double precision not null,
    std double precision not null,
    n int not null
  );
  `,
  // 42: sessions last 90 days now (config.ts). A stored session lifetime that is exactly the old default (8 h absolute, 2 h idle; e.g.
  // copied from the old compose default with "Move to settings") is removed, so the new default applies; any other value was chosen
  // by an admin and stays. It runs once: setting 8 h again afterwards is kept. The rev bump makes running instances reload; the change is
  // audited like a save (settings.update by the system, key names only).
  `
  create temporary table m42_removed on commit drop as
    with removed as (
      delete from settings
        where (key = 'SESSION_TTL_SECONDS' and value in ('28800'::jsonb, '"28800"'::jsonb))
           or (key = 'SESSION_IDLE_SECONDS' and value in ('7200'::jsonb, '"7200"'::jsonb))
        returning key)
    select key from removed;
  update settings_meta set rev = rev + 1 where id = 1 and exists (select 1 from m42_removed);
  insert into audit_log(actor, action, target, meta)
    select null, 'settings.update', null, jsonb_build_object('keys', jsonb_agg(key order by key), 'reason', 'session_defaults')
    from m42_removed having count(*) > 0;
  `,
  // 43: A/V-sync facts of the anonymous playback timing (playtiming.ts): how the stream was delivered, whether the server copied the
  // video, the sound mode and Web Audio routing, dropped / total frames and the A/V-affecting events. Still no user, profile or title.
  // Rerunnable (if not exists): tests rewind schema_migrations past 42 and migrate again.
  `
  alter table playback_timings
    add column if not exists delivery text check (delivery in ('direct','remux','transcode')),
    add column if not exists video_copy boolean,
    add column if not exists sound_mode text check (sound_mode in ('off','voices','night','both')),
    add column if not exists audio_routed boolean,
    add column if not exists dropped_frames int,
    add column if not exists total_frames int,
    add column if not exists track_switch boolean not null default false,
    add column if not exists reconnects int not null default 0,
    add column if not exists av_events int not null default 0;
  `,
  // 44: the anonymous playback timing learns whether a start used the next episode's info prepared during the autoplay countdown
  // (web/src/lib/player/prefetch.ts prepareNext): still no user, profile or title. Rerunnable.
  `
  alter table playback_timings add column if not exists from_next boolean not null default false;
  `,
  // 45: what the device was given, as fixed codes only (playtiming.ts allowlists them; no URL, id or title). Rerunnable.
  `
  alter table playback_timings
    add column if not exists video_out text,
    add column if not exists audio_out text;
  `,
  // 46: which kind of client a device is (clientKind(), filled at registration, TV claim and GET /api/me), the user's own name for it,
  // and the hand-off row: the latest thing each device played for a profile. Rerunnable.
  `
  alter table devices add column if not exists client text;
  alter table devices add column if not exists name text;
  do $$ begin
    if not exists (select 1 from pg_constraint where conname = 'devices_client_check') then
      alter table devices add constraint devices_client_check check (client in ('web','tizen','webos','firetv','desktop','android'));
    end if;
    if not exists (select 1 from pg_constraint where conname = 'devices_name_check') then
      alter table devices add constraint devices_name_check check (name is null or char_length(name) between 1 and 40);
    end if;
  end $$;
  create table if not exists handoff (
    profile_id     uuid not null references profiles(id) on delete cascade,
    user_id        uuid not null,
    device_id      text not null,
    item_id        text not null,
    series_id      text,
    position_ticks bigint not null,
    runtime_ticks  bigint,
    via            text check (via in ('airplay','chromecast')),
    started_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now(),
    primary key (profile_id, device_id),
    foreign key (user_id, device_id) references devices(user_id, device_id) on delete cascade
  );
  create index if not exists handoff_recent on handoff (profile_id, updated_at desc);
  `,
  // 47: users & permissions remodel. Roles become rows (built-ins seeded; env roles are synced at startup), role_settings and
  // user_limits get the full template + permission overrides as JSON, audit gets indexes. The old role_settings columns stay
  // (dual-written for one release so a rollback to 3.3 reads current values); a later migration drops them. Rerunnable.
  `
  create table if not exists roles (
    key text primary key check (key ~ '^[a-z][a-z0-9_-]{1,23}$'),
    label text check (label is null or char_length(label) between 1 and 30),
    base text not null,
    origin text not null check (origin in ('code','env','admin')),
    invitable boolean not null default true,
    position int not null default 0,
    created_at timestamptz not null default now(),
    created_by uuid references users(id) on delete set null
  );
  insert into roles(key, base, origin, invitable, position) values
    ('admin','admin','code',false,0), ('family','family','code',true,1), ('friend','friend','code',true,2), ('guest','guest','code',true,3)
    on conflict (key) do nothing;
  alter table role_settings
    add column if not exists template jsonb not null default '{}',
    add column if not exists perms jsonb not null default '{}';
  update role_settings set template =
       (case when transcoding is null then '{}'::jsonb else jsonb_build_object('transcoding', transcoding) end)
    || (case when max_height is null then '{}'::jsonb when max_height = 0 then '{"maxHeight": null}'::jsonb else jsonb_build_object('maxHeight', max_height) end)
    || (case when download is null then '{}'::jsonb else jsonb_build_object('download', download) end)
    || (case when max_downloads is null then '{}'::jsonb else jsonb_build_object('maxDownloads', max_downloads) end)
    || (case when download_max_height is null then '{}'::jsonb else jsonb_build_object('downloadMaxHeight', download_max_height) end)
    || (case when download_days is null then '{}'::jsonb else jsonb_build_object('downloadDays', download_days) end)
    || (case when remote_max_bitrate is null then '{}'::jsonb else jsonb_build_object('remoteMaxBitrate', remote_max_bitrate) end)
    where template = '{}'::jsonb;
  alter table user_limits
    add column if not exists transcoding boolean,
    add column if not exists max_height int check (max_height between 0 and 4320),
    add column if not exists download boolean,
    add column if not exists max_bitrate int check (max_bitrate between 300000 and 200000000),
    add column if not exists max_parental_rating int check (max_parental_rating between -1 and 21),
    add column if not exists download_days int check (download_days between 1 and 90),
    add column if not exists libraries jsonb,
    add column if not exists perms jsonb not null default '{}',
    add column if not exists note text check (char_length(note) <= 200);
  create index if not exists audit_log_target on audit_log(target, id desc) where target is not null;
  create index if not exists audit_log_action on audit_log(action, id desc);
  `,
  // 48: Live TV core (sources with import options, groups with release, rights, channels, logos, EPG, favourites, recent channels; devices.start_live)
  // Spec §6.1 SQL (2026-11-12); `if not exists` on every object makes it rerunnable. The own-feeds source kind is stored as 'manual'
  // (API and web say 'feeds'). Derived channel values (name, number, group, logo, EPG offset) live in livetv/channels.ts, not in a view.
  `
  -- 48: Live TV core. Sources and channel stream URLs are stored encrypted (APP_ENC_KEY blob, like settings.enc); *_hint is a
  -- masked display form (scheme://host/…) for the admin. Import fields (import_*) are rewritten by every refresh; admin
  -- overrides (*_override, hidden, group_id) never are. Programmes are EPG facts only (no user data) and are pruned daily.
  create table if not exists livetv_sources (
    id uuid primary key,
    kind text not null check (kind in ('m3u','manual')),
    name text not null check (char_length(name) between 1 and 60),
    url_enc text,                       -- m3u only
    url_hint text,
    epg_url_enc text,
    epg_hint text,
    user_agent text check (char_length(user_agent) <= 200),
    allow_lan boolean not null default false,
    refresh text not null default '24h' check (refresh in ('6h','12h','24h','weekly','manual')),
    skip_groups text[] not null default '{}', -- provider group-titles the admin did not pick (§9.1); never imported
    numbering text not null default 'chno' check (numbering in ('chno','order')), -- tvg-chno first, or list order only
    number_base int not null default 1,
    logo_pref text not null default 'm3u' check (logo_pref in ('m3u','xmltv')), -- which imported logo wins (own upload always)
    epg_shift_min int not null default 0 check (epg_shift_min between -720 and 840), -- EPG time offset of the source
    max_streams int check (max_streams between 1 and 50), -- provider's limit of channels at once; null = unknown
    enabled boolean not null default true,
    position int not null default 0,
    last_refresh_at timestamptz, last_ok_at timestamptz, last_error text, last_counts jsonb,
    epg_last_refresh_at timestamptz, epg_last_ok_at timestamptz, epg_last_error text, epg_counts jsonb,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
    check ((kind = 'm3u') = (url_enc is not null))
  );
  create table if not exists livetv_groups (
    id uuid primary key,
    name text not null check (char_length(name) between 1 and 40),
    kid_friendly boolean not null default false,
    released boolean not null default true, -- false: created by an import; hidden from every user until the admin releases it
    position int not null default 0,
    created_at timestamptz not null default now()
  );
  create unique index if not exists livetv_groups_name on livetv_groups(lower(name));
  create table if not exists livetv_group_map (           -- provider group-title -> group
    source_id uuid not null references livetv_sources(id) on delete cascade,
    provider_group text not null,
    group_id uuid not null references livetv_groups(id) on delete cascade,
    primary key (source_id, provider_group)
  );
  create table if not exists livetv_group_roles (
    group_id uuid not null references livetv_groups(id) on delete cascade,
    role text not null references roles(key) on delete cascade, -- roles table from migration 47 (Phase 0)
    primary key (group_id, role)
  );
  create table if not exists livetv_group_users (         -- per-user exception: allow = true adds, false removes
    group_id uuid not null references livetv_groups(id) on delete cascade,
    user_id uuid not null references users(id) on delete cascade,
    allow boolean not null,
    primary key (group_id, user_id)
  );
  create table if not exists livetv_channels (
    id uuid primary key,
    source_id uuid not null references livetv_sources(id) on delete cascade,
    source_key text not null,               -- tvg-id, else sha256(name + url without query)[0..32]
    stream_url_enc text,                    -- pulled feeds; null for push feeds
    stream_kind text not null check (stream_kind in ('hls','ts','srt')),
    ingest text not null default 'pull' check (ingest in ('pull','push')), -- push = SRT listener (§3.5), manual source only
    push_port int unique check (push_port between 1 and 65535),
    push_stream_id_enc text,                -- APP_ENC_KEY blob; push_stream_id_hint = first 6 chars for the admin
    push_stream_id_hint text,
    push_passphrase_enc text,
    allow_lan boolean,                      -- manual feeds; null = the source's value
    import_name text not null, import_number int, import_group text, import_logo_hash text, tvg_id text, tvg_name text,
    import_epg_shift_min int,               -- M3U tvg-shift (entry, else #EXTM3U header), in minutes; null = none
    name_override text check (char_length(name_override) between 1 and 60),
    number_override int check (number_override between 1 and 99999),
    group_override uuid references livetv_groups(id) on delete set null,
    logo_override_hash text,
    epg_shift_override_min int check (epg_shift_override_min between -720 and 840),
    hidden boolean not null default false,
    epg_source_id uuid references livetv_sources(id) on delete set null,
    epg_channel_id text,
    epg_match text not null default 'auto' check (epg_match in ('auto','manual','none')),
    epg_logo_hash text,                     -- <icon> of the matched XMLTV channel (fetched during the EPG refresh)
    probe jsonb,                            -- last probe: { at, ok, video, audio, needs }
    missing_since timestamptz,              -- not in the latest import; deleted 30 days later
    created_at timestamptz not null default now(),
    unique (source_id, source_key),
    check ((ingest = 'pull') = (stream_url_enc is not null)),
    check ((ingest = 'push') = (push_port is not null and push_stream_id_enc is not null and push_passphrase_enc is not null
                                and stream_kind = 'srt'))
  );
  create index if not exists livetv_channels_epg on livetv_channels(epg_source_id, epg_channel_id);
  create table if not exists livetv_logos (
    hash text primary key,                  -- sha256 of the bytes
    mime text not null check (mime in ('image/png','image/jpeg','image/webp')),
    bytes bytea not null check (octet_length(bytes) <= 524288),
    fetched_at timestamptz not null default now()
  );
  create table if not exists livetv_epg_channels (
    source_id uuid not null references livetv_sources(id) on delete cascade,
    xml_id text not null,
    names text[] not null,
    primary key (source_id, xml_id)
  );
  create table if not exists livetv_programmes (
    id bigserial primary key,
    source_id uuid references livetv_sources(id) on delete cascade, -- imported
    xml_channel text,
    channel_id uuid references livetv_channels(id) on delete cascade, -- manual entries (Phase 2)
    rule_id uuid,                                                      -- manual rule (Phase 2)
    start_at timestamptz not null,
    end_at timestamptz not null check (end_at > start_at),
    title text not null,
    subtitle text, description text, categories text[], episode text, series_key text,
    is_new boolean, previously_shown boolean, rating text,
    check ((source_id is not null and xml_channel is not null) or channel_id is not null)
  );
  create index if not exists livetv_programmes_src on livetv_programmes(source_id, xml_channel, start_at);
  create index if not exists livetv_programmes_ch on livetv_programmes(channel_id, start_at) where channel_id is not null;
  create index if not exists livetv_programmes_end on livetv_programmes(end_at);
  create table if not exists livetv_favourites (
    profile_id uuid not null references profiles(id) on delete cascade,
    channel_id uuid not null references livetv_channels(id) on delete cascade,
    position int not null default 0,
    primary key (profile_id, channel_id)
  );
  create table if not exists livetv_recent (              -- Zuletzt gesehen: newest first, at most 10 rows per profile (trimmed on write)
    profile_id uuid not null references profiles(id) on delete cascade,
    channel_id uuid not null references livetv_channels(id) on delete cascade,
    at timestamptz not null default now(),
    primary key (profile_id, channel_id)
  );
  create index if not exists livetv_recent_profile on livetv_recent(profile_id, at desc);
  alter table devices add column if not exists start_live boolean not null default false;
  `,
  // Live TV 49 (Task 17 review ruling): the XMLTV import streams into this staging table (short autocommitted inserts tagged with a run id)
  // and swaps into livetv_programmes in one short transaction, so no connection or row lock is held while the stream is read.
  `
  create unlogged table if not exists livetv_programmes_stage (
    run_id uuid not null,
    staged_at timestamptz not null default now(),
    source_id uuid not null,
    xml_channel text not null,
    start_at timestamptz not null,
    end_at timestamptz not null,
    title text not null,
    subtitle text, description text, categories text[], episode text, series_key text,
    is_new boolean, previously_shown boolean, rating text
  );
  create index if not exists livetv_programmes_stage_run on livetv_programmes_stage(run_id);
  `,
  // Live TV 50 (1c final review M4): the group lookups (the group list's per-group count, group deletes and merges) no longer scan
  `
  create index if not exists livetv_group_map_group on livetv_group_map(group_id);
  create index if not exists livetv_channels_group_override on livetv_channels(group_override) where group_override is not null;
  `,
  // 51: live starts in the anonymous playback timing (Task 39, ruling R34): mode 'live' carries the first-frame time only (playtiming.ts
  // keeps nothing else, no channel, no user). Widens migration 36's inline mode check, which Postgres auto-named
  // playback_timings_mode_check (dropped by name: a pattern match on "mode" would also hit sound_mode's check). Rerunnable.
  `
  alter table playback_timings drop constraint if exists playback_timings_mode_check;
  alter table playback_timings add constraint playback_timings_mode_check check (mode in ('direct','hls','live'));
  `,
  // 52: Live TV extra programme guides (docs/superpowers/specs/2026-11-14-livetv-extra-guides-design.md): a source of kind 'guide' is an
  // XMLTV guide of its own (no channels, no url_enc). guide_provider says where its XMLTV comes from (a link now, an uploaded file in
  // Stage 2; later API services add values), guide_scope the sources whose channels it may serve (null = all; never empty while
  // enabled), guide_file the stored file's name (Stage 2). Migration 48's inline kind check (auto-named livetv_sources_kind_check) is
  // dropped by name and re-added wider. Rerunnable.
  `
  alter table livetv_sources drop constraint if exists livetv_sources_kind_check;
  alter table livetv_sources add constraint livetv_sources_kind_check check (kind in ('m3u','manual','guide'));
  alter table livetv_sources add column if not exists guide_provider text;
  alter table livetv_sources add column if not exists guide_scope uuid[];
  alter table livetv_sources add column if not exists guide_file text;
  alter table livetv_sources drop constraint if exists livetv_sources_guide_provider_check;
  alter table livetv_sources add constraint livetv_sources_guide_provider_check check (guide_provider in ('xmltv_url','xmltv_file'));
  alter table livetv_sources drop constraint if exists livetv_sources_guide_check;
  alter table livetv_sources add constraint livetv_sources_guide_check check ((kind = 'guide') = (guide_provider is not null));
  `,
  // 53: Live TV extra guides Stage 2 (uploaded XMLTV files): what the admin card shows of a file guide's stored file, set together with
  // guide_file when an upload's import succeeded: the name it was uploaded with (cut, control characters dropped) and its size in
  // bytes. Rerunnable.
  `
  alter table livetv_sources add column if not exists guide_file_name text;
  alter table livetv_sources add column if not exists guide_file_bytes bigint;
  `,
  // 54: Live TV numbering fallback (livetv/import.ts chnoFallback): whether a list's own tvg-chno numbers repeat too much to number it,
  // so its channels are numbered by list order instead. Decided over the whole provider list (skipped groups included) and kept per
  // source, so ticking or unticking groups never renumbers channels; null = not decided yet (no import since, or a new URL). Rerunnable.
  `
  alter table livetv_sources add column if not exists chno_fallback boolean;
  `,
  // 55: Live TV Phase 3 recordings (spec §6.3 with plan Task 1's changes): the recording's mode is the shared stream's (passthrough /
  // remux / transcode), `starting` a start in progress under a lease (`claim_token` until `claim_until`), `deleting` a delete whose
  // revocations or file removal still have to be confirmed, `segments` the format it stores (ts, or fmp4 of an fMP4 passthrough), `follow_epg` + `prog_key` (normalised
  // title + "\n" + episode or sub-title) let a scheduled EPG recording follow its programme, `dir` is the uuid folder under
  // /recordings, `error` a fixed code. One slot per profile, channel and start while scheduled or recording; a rule plans each
  // airing once (its cancelled rows stay, so a re-import never plans them again). Rerunnable. (Index at merge time: the next free one.)
  `
  create table if not exists livetv_recording_rules (
    id uuid primary key,
    profile_id uuid not null references profiles(id) on delete cascade,
    user_id uuid not null references users(id) on delete cascade,
    kind text not null check (kind in ('series','time')),
    channel_id uuid references livetv_channels(id) on delete cascade, -- null = all channels of the profile's set (series only)
    series_key text check (char_length(series_key) <= 300),
    title text not null check (char_length(title) between 1 and 200),
    weekdays smallint[], start_time time, duration_min int check (duration_min between 1 and 1440), tz text check (char_length(tz) <= 64),
    only_new boolean not null default true,
    keep_max int check (keep_max between 1 and 100),
    pad_before_s int check (pad_before_s between 0 and 1800), pad_after_s int check (pad_after_s between 0 and 7200),
    enabled boolean not null default true,
    created_at timestamptz not null default now(),
    check ((kind = 'series') = (series_key is not null)),
    check (kind = 'series' or (channel_id is not null and weekdays is not null and start_time is not null and duration_min is not null and tz is not null))
  );
  create index if not exists livetv_recording_rules_profile on livetv_recording_rules(profile_id);
  create table if not exists livetv_recordings (
    id uuid primary key,
    profile_id uuid references profiles(id) on delete cascade,
    user_id uuid not null references users(id) on delete cascade,
    rule_id uuid references livetv_recording_rules(id) on delete set null,
    channel_id uuid references livetv_channels(id) on delete set null,
    channel_name text not null,
    title text not null, subtitle text, description text, episode text, series_key text,
    start_at timestamptz not null, end_at timestamptz not null, pad_before_s int not null check (pad_before_s between 0 and 1800), pad_after_s int not null,
    state text not null default 'scheduled' check (state in ('scheduled','starting','recording','done','partial','failed','cancelled','deleting')),
    claim_token uuid, claim_until timestamptz, -- the replica that starts (or resumes) it holds this lease; every later step checks it
    mode text check (mode in ('passthrough','remux','transcode')),
    segments text check (segments in ('ts','fmp4')),
    follow_epg boolean not null default false,
    prog_key text,
    storage text not null check (storage in ('ff','library')),
    dir uuid not null unique,               -- the folder under /recordings
    library_path text,                      -- relative path inside the library folder once exported
    export_state text check (export_state in ('pending','failed')), -- the library export waits for the store job, or failed (the HLS copy stays)
    jellyfin_item_id text,
    bytes bigint not null default 0, duration_s int, gaps jsonb not null default '[]',
    error text check (char_length(error) <= 40),
    keep boolean not null default false,
    visibility text not null default 'private' check (visibility in ('private','account','everyone')),
    shared_by uuid references users(id) on delete set null,
    watched_at timestamptz, delete_warned_at timestamptz, delete_after timestamptz,
    end_pending timestamptz, -- a longer end (programme overran) livetv has not acknowledged yet: sent again every tick until it is
    files_purged boolean not null default false, -- set by the delete path once livetv removed the files (the trigger below then queues nothing)
    created_at timestamptz not null default now(),
    check (end_at > start_at),
    unique (rule_id, channel_id, start_at)
  );
  create unique index if not exists livetv_recordings_slot on livetv_recordings(profile_id, channel_id, start_at) where state in ('scheduled','starting','recording');
  create index if not exists livetv_recordings_due on livetv_recordings(start_at) where state = 'scheduled';
  create index if not exists livetv_recordings_profile on livetv_recordings(profile_id, start_at desc);
  create index if not exists livetv_recordings_rule on livetv_recordings(rule_id) where rule_id is not null;
  -- the tick's running rows, the space job's deletes and the store job's exports (A-M4)
  create index if not exists livetv_recordings_active on livetv_recordings(state) where state in ('starting','recording','deleting');
  create index if not exists livetv_recordings_export on livetv_recordings(end_at) where export_state = 'pending';
  create table if not exists livetv_recording_progress (
    profile_id uuid not null references profiles(id) on delete cascade,
    recording_id uuid not null references livetv_recordings(id) on delete cascade,
    position_s int not null, updated_at timestamptz not null default now(),
    primary key (profile_id, recording_id)
  );
  -- files whose row went another way than the delete path (a profile or account deletion cascades the rows): queued here by the trigger,
  -- removed through livetv by the space job; usage counts them until then
  create table if not exists livetv_recording_purges (
    recording_id uuid primary key,
    dir uuid not null,
    library_path text,
    bytes bigint not null default 0,
    created_at timestamptz not null default now()
  );
  create or replace function livetv_recording_purge_queue() returns trigger language plpgsql as $$
  begin
    if not old.files_purged and (old.mode is not null or old.bytes > 0 or old.library_path is not null or old.state in ('starting','recording')) then
      insert into livetv_recording_purges(recording_id, dir, library_path, bytes) values (old.id, old.dir, old.library_path, old.bytes)
        on conflict (recording_id) do nothing;
    end if;
    return old;
  end $$;
  drop trigger if exists livetv_recordings_purge_queue on livetv_recordings;
  create trigger livetv_recordings_purge_queue before delete on livetv_recordings for each row execute function livetv_recording_purge_queue();
  `,
  // 56: Branding stage A (brand/repo.ts): the instance's brand as one row (`data` = the fields of brand/schema.ts, validated on every
  // read and write; no row = the defaults, rev 0) whose `rev` moves with every change (the public route's ETag, the conflict check of
  // a save), and the uploaded images by the sha256 of their sanitized bytes (brand/images.ts). Images no row refers to are deleted on a
  // save once an hour old. Rerunnable.
  `
  create table if not exists brand (
    id smallint primary key check (id = 1),
    data jsonb not null,
    rev bigint not null default 0,
    updated_at timestamptz,
    updated_by uuid references users(id) on delete set null
  );
  create table if not exists brand_images (
    hash text primary key check (hash ~ '^[0-9a-f]{64}$'),
    mime text not null check (mime in ('image/png','image/webp')),
    width int not null check (width > 0),
    height int not null check (height > 0),
    bytes bytea not null,
    created_at timestamptz not null default now()
  );
  `,
  // 57: Mail stage A outbox (mail/outbox.ts, mail/worker.ts; docs/superpowers/specs/2026-11-16-mail-design.md "Outbox"): one row per
  // mail. The address and the template params are encrypted (crypto.encrypt) while queued and set to null once the row is final; what
  // stays is the kind, the masked address, the keyed hash of the address (rate limits), state, codes and times. The workers claim due
  // rows with `for update skip locked` and a 2-minute lease. mail_outbox_sent serves the instance-wide hourly limit. Rerunnable.
  `
  create table if not exists mail_outbox (
    id uuid primary key,
    kind text not null check (kind ~ '^[a-z][a-z_]{0,39}$'),
    user_id uuid references users(id) on delete cascade,
    rcpt_enc text,
    rcpt_mask text not null,
    rcpt_key text not null,
    params_enc text,
    lang text not null check (lang in ('de','en','fr','es','it','tr','pl')),
    state text not null default 'queued' check (state in ('queued','sending','sent','failed')),
    attempts int not null default 0,
    next_at timestamptz not null default now(),
    lease_until timestamptz,
    last_code text check (last_code ~ '^[a-z][a-z0-9_]{0,39}$'),
    last_smtp int check (last_smtp between 200 and 599),
    dedupe text unique,
    created_at timestamptz not null default now(),
    sent_at timestamptz,
    finished_at timestamptz
  );
  create index if not exists mail_outbox_due on mail_outbox(next_at) where state in ('queued','sending');
  create index if not exists mail_outbox_rcpt on mail_outbox(rcpt_key, sent_at) where state = 'sent';
  create index if not exists mail_outbox_sent on mail_outbox(sent_at) where state = 'sent';
  `,
  // 58: Mail stage B (mail/welcome.ts, downloadExpiry.ts; docs/superpowers/plans/2026-11-16-mail-stage-b.md, Controller's calls 4 and 5):
  // users.welcomed_at claims the welcome mail once per account ever (the outbox forgets its rows after 30 days); every account that
  // exists at the deploy counts as welcomed, so the deploy mails nobody. downloads.expiry_warned_at: a licence is warned of its expiry
  // once. Rerunnable.
  `
  alter table users add column if not exists welcomed_at timestamptz;
  update users set welcomed_at = created_at where welcomed_at is null;
  alter table downloads add column if not exists expiry_warned_at timestamptz;
  `,
  // 59: wishes for chosen seasons (routes/seerr.ts): the season numbers a series wish asked for; null = the whole series (or a movie).
  // Shown in the account's request list. Rerunnable.
  `
  alter table seerr_requests add column if not exists seasons smallint[];
  `,
  // 60: managed media server stage 1 (docs/superpowers/specs/2026-11-17-managed-mediaserver-design.md "Backend storage"): the backend's half
  // of managed mode, one row (kind, setup progress, the generated admin account with its password encrypted, the libraries until they exist
  // in the server, the external server's address and key kept while managed mode is on). Rerunnable.
  `
  create table if not exists media_managed (
    id int primary key default 1 check (id = 1),
    kind text check (kind in ('ferrofin','jellyfin')),
    setup text not null default 'none'
      check (setup in ('none','applying','first_run','api_key','libraries','hwaccel','finishing','done','failed')),
    setup_error text check (setup_error ~ '^[a-z][a-z0-9_]{0,39}$'),
    admin_user text,
    admin_password_enc text,
    libraries jsonb not null default '[]',
    external_url text,
    external_key_enc text,
    updated_at timestamptz not null default now()
  );
  `,
  // 61: notifications center. group_key folds repeated notices into one group (kind|message key, see notifications/categories.ts);
  // A join title counts one level (a nested join adds an empty part), as groupKey() does.
  // hidden_at = cleared by the owner; notification_state holds read/hidden per person for broadcasts (user_id null). Rerunnable.
  // notification_state_note: the cascade from a deleted notification (retention) looks rows up by notification_id alone.
  `
  alter table notifications add column if not exists group_key text;
  alter table notifications add column if not exists hidden_at timestamptz;
  update notifications set group_key = kind || '|' || case
    when kind in ('update_available','update_failed','syscheck_problem','pin_locked','deletion_requested','deletion_done','deletion_failed','deletion_restored','access_ended','access_soon') then 'id:' || id
    when msg->'title'->>'key' is not null then msg->'title'->>'key'
    when jsonb_typeof(msg->'title'->'join') = 'array' then (
      select string_agg(case jsonb_typeof(e.v) when 'string' then e.v #>> '{}' when 'object' then coalesce(e.v->>'key', '') else '' end, '+' order by e.i)
      from jsonb_array_elements(msg->'title'->'join') with ordinality as e(v, i))
    else title end
  where group_key is null;
  create table if not exists notification_state(
    user_id uuid not null references users(id) on delete cascade,
    notification_id bigint not null references notifications(id) on delete cascade,
    read_at timestamptz,
    hidden_at timestamptz,
    primary key (user_id, notification_id)
  );
  create index if not exists notifications_created on notifications(created_at);
  create index if not exists notification_state_note on notification_state(notification_id);
  `,
  // 62: managed media server stage 2 (docs/superpowers/specs/2026-11-24-mediaserver-stage2-migration-design.md "Backend"): the Jellyfin a
  // move came from ({name, version, at}), the move's backend phase ({phase, error, jobId, startedAt, requestsWarning}) and the request
  // service's Jellyfin connection before the move ({hostname, port, useSsl, urlBase}; no secret). Read field by field (mediaserver/
  // store.ts). Rerunnable.
  `
  alter table media_managed add column if not exists migrated_from jsonb;
  alter table media_managed add column if not exists move jsonb
    check (move is null or move->>'phase' in ('copying','nfo','verify','switch','requests','done','failed'));
  alter table media_managed add column if not exists requests_prev jsonb;
  `,
  // 63: Home Assistant (docs/superpowers/specs/2026-12-13-homeassistant-design.md): the device opt-in (read by the MQTT publisher). Rerunnable.
  `
  alter table devices add column if not exists ha boolean not null default false;
  `,
];

export async function migrate(pool: pg.Pool): Promise<void> {
  const c = await pool.connect();
  try {
    // a migration (an index on a big table) and the wait for another instance's migration lock may take longer than the pool's
    // statement_timeout: no limit on this connection (reset before it goes back to the pool)
    await c.query('set statement_timeout = 0');
    await c.query('select pg_advisory_lock(727274)');
    await c.query('create table if not exists schema_migrations (version int primary key, at timestamptz not null default now())');
    for (let i = 0; i < MIGRATIONS.length; i++) {
      const done = await c.query('select 1 from schema_migrations where version = $1', [i + 1]);
      if (done.rowCount) continue;
      await c.query('begin');
      try {
        await c.query(MIGRATIONS[i]!);
        await c.query('insert into schema_migrations(version) values ($1)', [i + 1]);
        await c.query('commit');
      } catch (e) {
        await c.query('rollback');
        throw e;
      }
    }
  } finally {
    await c.query('select pg_advisory_unlock(727274)').catch(() => undefined);
    // back to the pool's limit; a connection that cannot reset is dropped
    const reset = await c.query('reset statement_timeout').then(() => true, () => false);
    c.release(reset ? undefined : new Error('statement_timeout reset failed'));
  }
}
