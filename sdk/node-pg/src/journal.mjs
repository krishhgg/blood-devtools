import {
  assertSafePgIdentifier,
  isCredentialColumnName,
  qualifyTableName,
  quoteIdent,
} from "./sql.mjs";

export const DEFAULT_AUDIT_SCHEMA = "_bdev_audit";

function buildJournalInstallSql(auditSchema) {
  const qSchema = quoteIdent(auditSchema);
  return `
CREATE SCHEMA IF NOT EXISTS ${qSchema};

CREATE TABLE IF NOT EXISTS ${qSchema}.tracked_tables (
  table_schema TEXT NOT NULL,
  table_name TEXT NOT NULL,
  pk_columns TEXT[] NOT NULL,
  approved_columns TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  PRIMARY KEY (table_schema, table_name)
);

CREATE TABLE IF NOT EXISTS ${qSchema}.tx_journal (
  seq BIGSERIAL PRIMARY KEY,
  pg_xid TEXT NOT NULL DEFAULT pg_current_xact_id()::text,
  backend_pid INTEGER NOT NULL DEFAULT pg_backend_pid(),
  bdev_tx_id TEXT,
  bdev_run_id TEXT,
  bdev_request_id TEXT,
  bdev_connection_id TEXT,
  bdev_savepoint TEXT,
  table_schema TEXT NOT NULL,
  table_name TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('insert', 'update', 'delete')),
  pk_columns TEXT[] NOT NULL,
  pk_digest TEXT NOT NULL,
  old_pk_digest TEXT,
  pk_changed BOOLEAN NOT NULL DEFAULT FALSE,
  changed_columns TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  approved_columns TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  before_values JSONB,
  after_values JSONB,
  values_omitted BOOLEAN NOT NULL DEFAULT TRUE,
  trigger_depth INTEGER NOT NULL DEFAULT 1,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS tx_journal_bdev_tx_idx
  ON ${qSchema}.tx_journal (bdev_tx_id, seq);

CREATE INDEX IF NOT EXISTS tx_journal_external_idx
  ON ${qSchema}.tx_journal (seq)
  WHERE bdev_tx_id IS NULL AND bdev_run_id IS NULL;

CREATE TABLE IF NOT EXISTS ${qSchema}.tx_truncate_events (
  seq BIGSERIAL PRIMARY KEY,
  pg_xid TEXT NOT NULL DEFAULT pg_current_xact_id()::text,
  backend_pid INTEGER NOT NULL DEFAULT pg_backend_pid(),
  bdev_tx_id TEXT,
  bdev_run_id TEXT,
  table_schema TEXT NOT NULL,
  table_name TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS tx_truncate_bdev_tx_idx
  ON ${qSchema}.tx_truncate_events (bdev_tx_id, seq);

CREATE OR REPLACE FUNCTION ${qSchema}.is_credential_column(col_name TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
AS $bdev_fn$
DECLARE
  lc TEXT;
BEGIN
  IF col_name IS NULL OR btrim(col_name) = '' THEN
    RETURN TRUE;
  END IF;
  lc := lower(btrim(col_name));
  IF lc IN (
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'x-auth-token',
    'x-csrf-token',
    'x-xsrf-token',
    'x-session-token',
    'www-authenticate',
    'proxy-authenticate'
  ) THEN
    RETURN TRUE;
  END IF;
  RETURN (
    position('secret' IN lc) > 0 OR
    position('token' IN lc) > 0 OR
    position('key' IN lc) > 0 OR
    position('password' IN lc) > 0 OR
    position('passwd' IN lc) > 0 OR
    position('pwd' IN lc) > 0 OR
    position('credential' IN lc) > 0 OR
    position('bearer' IN lc) > 0 OR
    position('jwt' IN lc) > 0 OR
    position('session' IN lc) > 0 OR
    position('private' IN lc) > 0 OR
    position('auth' IN lc) > 0 OR
    position('signature' IN lc) > 0 OR
    position('cvv' IN lc) > 0 OR
    position('cvc' IN lc) > 0 OR
    position('ssn' IN lc) > 0 OR
    position('cookie' IN lc) > 0 OR
    position('passphrase' IN lc) > 0
  );
END;
$bdev_fn$;

CREATE OR REPLACE FUNCTION ${qSchema}.compute_pk_digest(
  tbl_name TEXT,
  pk_cols TEXT[],
  row_j JSONB
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $bdev_fn$
DECLARE
  preimage TEXT;
  col TEXT;
  val TEXT;
BEGIN
  preimage := 'bdev.pg.pk.v1|' || octet_length(tbl_name)::text || ':' || tbl_name;
  FOREACH col IN ARRAY pk_cols LOOP
    val := row_j ->> col;
    IF val IS NULL THEN
      preimage := preimage || '|' || octet_length(col)::text || ':' || col || '=N';
    ELSE
      preimage := preimage || '|' || octet_length(col)::text || ':' || col || '=V' || octet_length(val)::text || ':' || val;
    END IF;
  END LOOP;
  RETURN 'sha256:' || encode(sha256(convert_to(preimage, 'UTF8')), 'hex');
END;
$bdev_fn$;

CREATE OR REPLACE FUNCTION ${qSchema}.jsonb_exceeds_depth(
  val JSONB,
  max_depth INT DEFAULT 16,
  cur_depth INT DEFAULT 0
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
AS $bdev_fn$
DECLARE
  jtype TEXT;
  v JSONB;
  elem JSONB;
BEGIN
  IF val IS NULL THEN
    RETURN FALSE;
  END IF;
  IF cur_depth > max_depth THEN
    RETURN TRUE;
  END IF;
  jtype := jsonb_typeof(val);
  IF jtype = 'object' THEN
    FOR v IN SELECT value FROM jsonb_each(val) LOOP
      IF ${qSchema}.jsonb_exceeds_depth(v, max_depth, cur_depth + 1) THEN
        RETURN TRUE;
      END IF;
    END LOOP;
  ELSIF jtype = 'array' THEN
    FOR elem IN SELECT value FROM jsonb_array_elements(val) LOOP
      IF ${qSchema}.jsonb_exceeds_depth(elem, max_depth, cur_depth + 1) THEN
        RETURN TRUE;
      END IF;
    END LOOP;
  END IF;
  RETURN FALSE;
END;
$bdev_fn$;

CREATE OR REPLACE FUNCTION ${qSchema}.scrub_scalar_text(raw TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $bdev_fn$
DECLARE
  out_text TEXT;
BEGIN
  IF raw IS NULL THEN
    RETURN NULL;
  END IF;
  out_text := raw;
  out_text := regexp_replace(out_text, '-----BEGIN [^-]*PRIVATE KEY-----[\\s\\S]*?(-----END [^-]*PRIVATE KEY-----|$)', '[REDACTED_PRIVATE_KEY]', 'gi');
  out_text := regexp_replace(out_text, '://[^/@\\s]+@', '://[REDACTED]@', 'g');
  out_text := regexp_replace(out_text, '\\yeyJ[A-Za-z0-9_-]{3,}\\.[A-Za-z0-9_-]{6,}\\.[A-Za-z0-9_-]{4,}\\y', '[REDACTED]', 'g');
  out_text := regexp_replace(out_text, '\\y(authorization|proxy-authorization|cookie|set-cookie)[ \\t]*:[ \\t]*[^\\r\\n]+', '\\1: [REDACTED]', 'gi');
  out_text := regexp_replace(out_text, '\\y(Bearer|Basic|Digest|ApiKey|Api-Key)[ \\t]+[^\\s"'',;)}\\]<>]+', '\\1 [REDACTED]', 'gi');
  out_text := regexp_replace(out_text, '\\y(github_pat_|sk_live_|sk_test_|rk_live_|rk_test_|pk_live_|sq0csp-|sq0atp-|glpat-|xox[baprs]-|pypi-|gh[pousr]_|npm_|AIza|AKIA|ASIA|sk-|hf_|SG\\.)[A-Za-z0-9._~+/=-]{8,}', '[REDACTED]', 'g');
  out_text := regexp_replace(out_text, '(["'']?[A-Za-z0-9_-]*(secret|token|password|passwd|pwd|credential|api_key|apikey|passphrase|cookie|authorization|private_key|session)[A-Za-z0-9_-]*["'']?)[ \\t]*([=:])[ \\t]*("[^"]*"|''[^'']*''|[^\\s,;)}\\]<>]+)', '\\1\\3[REDACTED]', 'gi');
  out_text := regexp_replace(out_text, '(^|[\\r\\n\\s;,|(])DETAIL:[^\\r\\n]*', '\\1DETAIL: [REDACTED]', 'gi');
  IF char_length(out_text) > 512 THEN
    out_text := left(out_text, 512);
  END IF;
  RETURN out_text;
END;
$bdev_fn$;

CREATE OR REPLACE FUNCTION ${qSchema}.scrub_text_value(raw TEXT, depth INT DEFAULT 0)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $bdev_fn$
DECLARE
  trimmed TEXT;
  first_ch TEXT;
  last_ch TEXT;
  parsed_j JSONB;
  unwrapped TEXT;
  scrubbed_j JSONB;
  out_text TEXT;
  obj_start INT;
  arr_start INT;
  start_pos INT;
  candidate TEXT;
BEGIN
  IF raw IS NULL THEN
    RETURN NULL;
  END IF;
  IF depth > 16 THEN
    RETURN '[REDACTED]';
  END IF;
  trimmed := btrim(raw, E' \\t\\r\\n\\f\\x0b\\uFEFF');
  IF trimmed = '' THEN
    RETURN left(raw, 512);
  END IF;
  first_ch := left(trimmed, 1);
  last_ch := right(trimmed, 1);

  -- 1. JSON object/array serialized inside a TEXT/VARCHAR/CHAR column: parse as
  --    JSONB and run through the recursive JSONB credential scrubber. Fail closed
  --    to '[REDACTED]' on malformed JSON, excessive nesting (>16), or ambiguity.
  IF first_ch IN ('{', '[') THEN
    BEGIN
      parsed_j := trimmed::jsonb;
    EXCEPTION WHEN OTHERS THEN
      RETURN '[REDACTED]';
    END;
    IF ${qSchema}.jsonb_exceeds_depth(parsed_j, 16 - depth, 0) THEN
      RETURN '[REDACTED]';
    END IF;
    scrubbed_j := ${qSchema}.scrub_jsonb_credentials(parsed_j, depth);
    out_text := scrubbed_j::text;
    IF char_length(out_text) > 512 THEN
      out_text := left(out_text, 512);
    END IF;
    RETURN out_text;
  END IF;

  -- 2. Double-encoded JSON string literal wrapping a JSON object or array.
  IF first_ch = '"' AND last_ch = '"' AND char_length(trimmed) >= 4 THEN
    BEGIN
      parsed_j := trimmed::jsonb;
      IF jsonb_typeof(parsed_j) = 'string' THEN
        unwrapped := btrim(parsed_j #>> '{}', E' \\t\\r\\n\\f\\x0b\\uFEFF');
        IF left(unwrapped, 1) IN ('{', '[') THEN
          RETURN ${qSchema}.scrub_text_value(unwrapped, depth + 1);
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;

  -- 3. Embedded JSON object/array structure inside free-form text: parse and scrub
  --    structurally if valid suffix within depth cap; otherwise fail closed.
  IF (position('{' IN trimmed) > 0 AND position(':' IN trimmed) > 0)
     OR (position('[' IN trimmed) > 0 AND position('{' IN trimmed) > 0) THEN
    obj_start := position('{' IN trimmed);
    arr_start := position('[' IN trimmed);
    IF obj_start > 0 AND (arr_start = 0 OR obj_start < arr_start) THEN
      start_pos := obj_start;
    ELSE
      start_pos := arr_start;
    END IF;
    candidate := btrim(substring(trimmed FROM start_pos), E' \\t\\r\\n\\f\\x0b\\uFEFF');
    BEGIN
      parsed_j := candidate::jsonb;
    EXCEPTION WHEN OTHERS THEN
      RETURN '[REDACTED]';
    END;
    IF ${qSchema}.jsonb_exceeds_depth(parsed_j, 16 - depth, 0) THEN
      RETURN '[REDACTED]';
    END IF;
    scrubbed_j := ${qSchema}.scrub_jsonb_credentials(parsed_j, depth);
    out_text := ${qSchema}.scrub_scalar_text(left(trimmed, start_pos - 1)) || scrubbed_j::text;
    IF char_length(out_text) > 512 THEN
      out_text := left(out_text, 512);
    END IF;
    RETURN out_text;
  END IF;

  -- 4. Plain scalar text: run inline credential-pattern scrubbing.
  RETURN ${qSchema}.scrub_scalar_text(raw);
END;
$bdev_fn$;

CREATE OR REPLACE FUNCTION ${qSchema}.scrub_jsonb_credentials(val JSONB, depth INT DEFAULT 0)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $bdev_fn$
DECLARE
  jtype TEXT;
  res JSONB;
  k TEXT;
  v JSONB;
  elem JSONB;
BEGIN
  IF val IS NULL THEN
    RETURN NULL;
  END IF;
  IF depth > 16 THEN
    RETURN to_jsonb('[REDACTED]'::text);
  END IF;
  jtype := jsonb_typeof(val);
  IF jtype = 'object' THEN
    res := '{}'::jsonb;
    FOR k, v IN SELECT key, value FROM jsonb_each(val) LOOP
      IF ${qSchema}.is_credential_column(k) THEN
        res := res || jsonb_build_object(k, '[REDACTED]');
      ELSE
        res := res || jsonb_build_object(k, ${qSchema}.scrub_jsonb_credentials(v, depth + 1));
      END IF;
    END LOOP;
    RETURN res;
  ELSIF jtype = 'array' THEN
    res := '[]'::jsonb;
    FOR elem IN SELECT value FROM jsonb_array_elements(val) LOOP
      res := res || jsonb_build_array(${qSchema}.scrub_jsonb_credentials(elem, depth + 1));
    END LOOP;
    RETURN res;
  ELSIF jtype = 'string' THEN
    RETURN to_jsonb(${qSchema}.scrub_text_value(val #>> '{}', depth + 1));
  ELSE
    RETURN val;
  END IF;
END;
$bdev_fn$;

CREATE OR REPLACE FUNCTION ${qSchema}.extract_approved_values(
  row_j JSONB,
  allowed_cols TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $bdev_fn$
DECLARE
  out_arr JSONB := '[]'::jsonb;
  col TEXT;
  raw_val JSONB;
  jtype TEXT;
  vtype TEXT;
  raw_txt TEXT;
  clean_txt TEXT;
  scrubbed_j JSONB;
  was_redacted BOOLEAN;
BEGIN
  IF row_j IS NULL OR allowed_cols IS NULL OR array_length(allowed_cols, 1) IS NULL THEN
    RETURN NULL;
  END IF;
  FOREACH col IN ARRAY allowed_cols LOOP
    IF ${qSchema}.is_credential_column(col) THEN
      CONTINUE;
    END IF;
    IF NOT (row_j ? col) THEN
      CONTINUE;
    END IF;
    raw_val := row_j -> col;
    jtype := jsonb_typeof(raw_val);
    was_redacted := FALSE;
    IF raw_val IS NULL OR jtype = 'null' THEN
      vtype := 'null';
      clean_txt := NULL;
    ELSIF jtype = 'boolean' THEN
      vtype := 'bool';
      clean_txt := raw_val #>> '{}';
    ELSIF jtype = 'number' THEN
      raw_txt := raw_val #>> '{}';
      IF position('.' IN raw_txt) > 0 OR position('e' IN lower(raw_txt)) > 0 THEN
        vtype := 'float';
      ELSE
        vtype := 'int';
      END IF;
      clean_txt := raw_txt;
    ELSIF jtype IN ('object', 'array') THEN
      vtype := 'json';
      IF ${qSchema}.jsonb_exceeds_depth(raw_val, 16, 0) THEN
        clean_txt := '[REDACTED]';
        was_redacted := TRUE;
      ELSE
        scrubbed_j := ${qSchema}.scrub_jsonb_credentials(raw_val, 0);
        clean_txt := left(scrubbed_j::text, 512);
        was_redacted := (scrubbed_j IS DISTINCT FROM raw_val);
      END IF;
    ELSE
      vtype := 'text';
      raw_txt := raw_val #>> '{}';
      clean_txt := ${qSchema}.scrub_text_value(raw_txt, 0);
      was_redacted := (clean_txt IS DISTINCT FROM raw_txt);
    END IF;
    out_arr := out_arr || jsonb_build_array(
      jsonb_build_object(
        'column', col,
        'value_preview', clean_txt,
        'value_type', vtype,
        'redacted', was_redacted
      )
    );
    IF jsonb_array_length(out_arr) >= 64 THEN
      EXIT;
    END IF;
  END LOOP;
  IF jsonb_array_length(out_arr) = 0 THEN
    RETURN NULL;
  END IF;
  RETURN out_arr;
END;
$bdev_fn$;

CREATE OR REPLACE FUNCTION ${qSchema}.audit_row_trigger()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $bdev_fn$
DECLARE
  meta_pk_cols TEXT[];
  meta_approved TEXT[];
  safe_approved TEXT[] := ARRAY[]::TEXT[];
  col TEXT;
  tx_id_val TEXT;
  run_id_val TEXT;
  req_id_val TEXT;
  conn_id_val TEXT;
  sp_name_val TEXT;
  synth_enabled BOOLEAN;
  old_j JSONB;
  new_j JSONB;
  display_table TEXT;
  pk_d TEXT;
  old_pk_d TEXT;
  pk_ch BOOLEAN := FALSE;
  chg_cols TEXT[];
  before_vals JSONB := NULL;
  after_vals JSONB := NULL;
  vals_omitted BOOLEAN := TRUE;
  op_str TEXT;
BEGIN
  SELECT t.pk_columns, t.approved_columns
    INTO meta_pk_cols, meta_approved
    FROM ${qSchema}.tracked_tables t
   WHERE t.table_schema = TG_TABLE_SCHEMA
     AND t.table_name = TG_TABLE_NAME;

  IF NOT FOUND OR meta_pk_cols IS NULL OR array_length(meta_pk_cols, 1) IS NULL THEN
    RETURN NULL;
  END IF;

  -- Strictly read transaction-local GUCs (set via set_config(..., true)).
  tx_id_val := NULLIF(current_setting('bdev.tx_id', true), '');
  run_id_val := NULLIF(current_setting('bdev.run_id', true), '');
  req_id_val := NULLIF(current_setting('bdev.request_id', true), '');
  conn_id_val := NULLIF(current_setting('bdev.connection_id', true), '');
  sp_name_val := NULLIF(current_setting('bdev.savepoint_name', true), '');
  synth_enabled := (COALESCE(current_setting('bdev.synthetic_row_values', true), 'off') = 'on');

  display_table := CASE
    WHEN TG_TABLE_SCHEMA = 'public' THEN TG_TABLE_NAME
    ELSE TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME
  END;

  -- Belt-and-suspenders pre-journal exclusion: credential columns are NEVER allowed
  -- in safe_approved even if manually inserted into tracked_tables.
  IF meta_approved IS NOT NULL THEN
    FOREACH col IN ARRAY meta_approved LOOP
      IF NOT ${qSchema}.is_credential_column(col) THEN
        safe_approved := array_append(safe_approved, col);
      END IF;
    END LOOP;
  END IF;

  IF TG_OP = 'INSERT' THEN
    op_str := 'insert';
    new_j := to_jsonb(NEW);
    pk_d := ${qSchema}.compute_pk_digest(display_table, meta_pk_cols, new_j);
    SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::TEXT[])
      INTO chg_cols
      FROM jsonb_object_keys(new_j) AS k;
    IF synth_enabled AND array_length(safe_approved, 1) IS NOT NULL THEN
      after_vals := ${qSchema}.extract_approved_values(new_j, safe_approved);
      IF after_vals IS NOT NULL THEN
        vals_omitted := FALSE;
      END IF;
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    op_str := 'delete';
    old_j := to_jsonb(OLD);
    pk_d := ${qSchema}.compute_pk_digest(display_table, meta_pk_cols, old_j);
    SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::TEXT[])
      INTO chg_cols
      FROM jsonb_object_keys(old_j) AS k;
    IF synth_enabled AND array_length(safe_approved, 1) IS NOT NULL THEN
      before_vals := ${qSchema}.extract_approved_values(old_j, safe_approved);
      IF before_vals IS NOT NULL THEN
        vals_omitted := FALSE;
      END IF;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    op_str := 'update';
    old_j := to_jsonb(OLD);
    new_j := to_jsonb(NEW);
    pk_d := ${qSchema}.compute_pk_digest(display_table, meta_pk_cols, new_j);
    old_pk_d := ${qSchema}.compute_pk_digest(display_table, meta_pk_cols, old_j);
    pk_ch := (old_pk_d IS DISTINCT FROM pk_d);
    IF NOT pk_ch THEN
      old_pk_d := NULL;
    END IF;
    SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::TEXT[])
      INTO chg_cols
      FROM (
        SELECT key AS k
          FROM jsonb_each(new_j)
         WHERE (old_j -> key) IS DISTINCT FROM (new_j -> key)
      ) diff_keys;
    IF synth_enabled AND array_length(safe_approved, 1) IS NOT NULL THEN
      before_vals := ${qSchema}.extract_approved_values(old_j, safe_approved);
      after_vals := ${qSchema}.extract_approved_values(new_j, safe_approved);
      IF before_vals IS NOT NULL OR after_vals IS NOT NULL THEN
        vals_omitted := FALSE;
      END IF;
    END IF;
  ELSE
    RETURN NULL;
  END IF;

  INSERT INTO ${qSchema}.tx_journal (
    bdev_tx_id,
    bdev_run_id,
    bdev_request_id,
    bdev_connection_id,
    bdev_savepoint,
    table_schema,
    table_name,
    op,
    pk_columns,
    pk_digest,
    old_pk_digest,
    pk_changed,
    changed_columns,
    approved_columns,
    before_values,
    after_values,
    values_omitted,
    trigger_depth
  ) VALUES (
    tx_id_val,
    run_id_val,
    req_id_val,
    conn_id_val,
    sp_name_val,
    TG_TABLE_SCHEMA,
    TG_TABLE_NAME,
    op_str,
    meta_pk_cols,
    pk_d,
    old_pk_d,
    pk_ch,
    COALESCE(chg_cols, ARRAY[]::TEXT[]),
    CASE WHEN vals_omitted THEN ARRAY[]::TEXT[] ELSE safe_approved END,
    before_vals,
    after_vals,
    vals_omitted,
    pg_trigger_depth()
  );

  RETURN NULL;
END;
$bdev_fn$;

CREATE OR REPLACE FUNCTION ${qSchema}.audit_truncate_trigger()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $bdev_fn$
DECLARE
  tx_id_val TEXT;
  run_id_val TEXT;
BEGIN
  tx_id_val := NULLIF(current_setting('bdev.tx_id', true), '');
  run_id_val := NULLIF(current_setting('bdev.run_id', true), '');
  INSERT INTO ${qSchema}.tx_truncate_events (
    bdev_tx_id,
    bdev_run_id,
    table_schema,
    table_name
  ) VALUES (
    tx_id_val,
    run_id_val,
    TG_TABLE_SCHEMA,
    TG_TABLE_NAME
  );
  RETURN NULL;
END;
$bdev_fn$;
`;
}

/**
 * Installs the transactional audit journal schema, tables, pre-journal
 * credential-excluding functions, and row/truncate trigger functions.
 */
export async function installPostgresAuditJournal(queryable, options = {}) {
  const auditSchema = assertSafePgIdentifier(
    options.auditSchema ?? DEFAULT_AUDIT_SCHEMA,
    "auditSchema",
  );
  await queryable.query(buildJournalInstallSql(auditSchema));
  return { auditSchema };
}

/**
 * Discovers a table's primary-key columns from PostgreSQL system catalogs.
 */
export async function discoverTablePrimaryKey(queryable, { schema = "public", table }) {
  assertSafePgIdentifier(schema, "schema");
  assertSafePgIdentifier(table, "table");
  const res = await queryable.query(
    `
    SELECT a.attname AS column_name
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
        ON k.ord <= i.indnkeyatts
      JOIN pg_attribute a
        ON a.attrelid = c.oid
       AND a.attnum = k.attnum
     WHERE n.nspname = $1
       AND c.relname = $2
       AND i.indisprimary
     ORDER BY k.ord
    `,
    [schema, table],
  );
  return res.rows.map((r) => r.column_name);
}

/**
 * Registers a table for transactional trigger-written journal capture.
 *
 * Pre-journal default-deny: any column matching `isCredentialColumnName` is
 * unconditionally excluded from `approvedColumns` before registration AND again
 * inside the PL/pgSQL trigger.
 */
export async function trackPostgresTable(
  queryable,
  {
    schema = "public",
    table,
    pkColumns = null,
    approvedColumns = [],
    auditSchema = DEFAULT_AUDIT_SCHEMA,
  },
) {
  assertSafePgIdentifier(schema, "schema");
  assertSafePgIdentifier(table, "table");
  assertSafePgIdentifier(auditSchema, "auditSchema");

  const resolvedPk =
    Array.isArray(pkColumns) && pkColumns.length > 0
      ? pkColumns.map((c) => assertSafePgIdentifier(c, "pkColumn"))
      : await discoverTablePrimaryKey(queryable, { schema, table });

  if (resolvedPk.length === 0) {
    return {
      tracked: false,
      schema,
      table,
      qualifiedTable: qualifyTableName(schema, table),
      reason: "table has no primary key; row-level audit trigger unsupported",
    };
  }

  const safeApproved = [];
  const excludedCredentialColumns = [];
  for (const col of approvedColumns ?? []) {
    if (typeof col !== "string" || col.trim().length === 0) {
      continue;
    }
    const clean = assertSafePgIdentifier(col.trim(), "approvedColumn");
    if (isCredentialColumnName(clean)) {
      excludedCredentialColumns.push(clean);
      continue;
    }
    if (!safeApproved.includes(clean)) {
      safeApproved.push(clean);
    }
  }

  const qAudit = quoteIdent(auditSchema);
  const qSchema = quoteIdent(schema);
  const qTable = quoteIdent(table);
  const rowTrig = quoteIdent(`_bdev_row_audit_${auditSchema}`);
  const truncTrig = quoteIdent(`_bdev_trunc_audit_${auditSchema}`);

  await queryable.query(
    `
    INSERT INTO ${qAudit}.tracked_tables (table_schema, table_name, pk_columns, approved_columns)
    VALUES ($1, $2, $3::text[], $4::text[])
    ON CONFLICT (table_schema, table_name)
    DO UPDATE SET pk_columns = EXCLUDED.pk_columns, approved_columns = EXCLUDED.approved_columns
    `,
    [schema, table, resolvedPk, safeApproved],
  );

  await queryable.query(`DROP TRIGGER IF EXISTS ${rowTrig} ON ${qSchema}.${qTable}`);
  await queryable.query(
    `CREATE TRIGGER ${rowTrig} AFTER INSERT OR UPDATE OR DELETE ON ${qSchema}.${qTable} FOR EACH ROW EXECUTE FUNCTION ${qAudit}.audit_row_trigger()`,
  );
  await queryable.query(`DROP TRIGGER IF EXISTS ${truncTrig} ON ${qSchema}.${qTable}`);
  await queryable.query(
    `CREATE TRIGGER ${truncTrig} AFTER TRUNCATE ON ${qSchema}.${qTable} FOR EACH STATEMENT EXECUTE FUNCTION ${qAudit}.audit_truncate_trigger()`,
  );

  return {
    tracked: true,
    schema,
    table,
    qualifiedTable: qualifyTableName(schema, table),
    pkColumns: resolvedPk,
    approvedColumns: safeApproved,
    excludedCredentialColumns,
  };
}

export async function untrackPostgresTable(
  queryable,
  { schema = "public", table, auditSchema = DEFAULT_AUDIT_SCHEMA },
) {
  assertSafePgIdentifier(schema, "schema");
  assertSafePgIdentifier(table, "table");
  assertSafePgIdentifier(auditSchema, "auditSchema");
  const qAudit = quoteIdent(auditSchema);
  const qSchema = quoteIdent(schema);
  const qTable = quoteIdent(table);
  const rowTrig = quoteIdent(`_bdev_row_audit_${auditSchema}`);
  const truncTrig = quoteIdent(`_bdev_trunc_audit_${auditSchema}`);
  await queryable.query(`DROP TRIGGER IF EXISTS ${rowTrig} ON ${qSchema}.${qTable}`);
  await queryable.query(`DROP TRIGGER IF EXISTS ${truncTrig} ON ${qSchema}.${qTable}`);
  await queryable.query(
    `DELETE FROM ${qAudit}.tracked_tables WHERE table_schema = $1 AND table_name = $2`,
    [schema, table],
  );
}

export async function loadTrackedTableSet(queryable, auditSchema = DEFAULT_AUDIT_SCHEMA) {
  assertSafePgIdentifier(auditSchema, "auditSchema");
  const qAudit = quoteIdent(auditSchema);
  const res = await queryable.query(
    `SELECT table_schema, table_name, pk_columns, approved_columns FROM ${qAudit}.tracked_tables`,
  );
  const map = new Map();
  for (const row of res.rows) {
    const qualified = qualifyTableName(row.table_schema, row.table_name);
    map.set(qualified, {
      schema: row.table_schema,
      table: row.table_name,
      pkColumns: row.pk_columns ?? [],
      approvedColumns: row.approved_columns ?? [],
    });
  }
  return map;
}

export async function readTransactionJournal(
  queryable,
  { txId, auditSchema = DEFAULT_AUDIT_SCHEMA },
) {
  assertSafePgIdentifier(auditSchema, "auditSchema");
  const qAudit = quoteIdent(auditSchema);
  const rowsRes = await queryable.query(
    `
    SELECT
      seq::text AS seq,
      pg_xid,
      backend_pid,
      bdev_tx_id,
      bdev_run_id,
      bdev_request_id,
      bdev_connection_id,
      bdev_savepoint,
      table_schema,
      table_name,
      op,
      pk_columns,
      pk_digest,
      old_pk_digest,
      pk_changed,
      changed_columns,
      approved_columns,
      before_values,
      after_values,
      values_omitted,
      trigger_depth,
      (EXTRACT(EPOCH FROM recorded_at) * 1000000000)::bigint::text AS recorded_unix_ns
    FROM ${qAudit}.tx_journal
    WHERE bdev_tx_id = $1
    ORDER BY seq ASC
    `,
    [txId],
  );

  const truncRes = await queryable.query(
    `
    SELECT
      seq::text AS seq,
      pg_xid,
      backend_pid,
      bdev_tx_id,
      bdev_run_id,
      table_schema,
      table_name
    FROM ${qAudit}.tx_truncate_events
    WHERE bdev_tx_id = $1
    ORDER BY seq ASC
    `,
    [txId],
  );

  return {
    rows: rowsRes.rows,
    truncates: truncRes.rows,
  };
}

/**
 * Captures a commit-safe external journal cursor using PostgreSQL's current
 * MVCC snapshot so overlapping long-running external transactions that allocate
 * lower `seq` values and commit later are never silently skipped.
 */
export async function captureJournalWatermark(queryable, auditSchema = DEFAULT_AUDIT_SCHEMA) {
  assertSafePgIdentifier(auditSchema, "auditSchema");
  const qAudit = quoteIdent(auditSchema);
  const res = await queryable.query(
    `
    SELECT
      COALESCE(MAX(seq), 0)::text AS max_seq,
      (pg_snapshot_xmin(pg_current_snapshot()) = pg_snapshot_xmax(pg_current_snapshot())) AS no_active_tx,
      COALESCE(
        array_agg(seq::text) FILTER (WHERE bdev_tx_id IS NULL AND bdev_run_id IS NULL),
        ARRAY[]::text[]
      ) AS visible_ext_seqs
    FROM ${qAudit}.tx_journal
    `,
  );
  const row = res.rows[0];
  const maxSeq = BigInt(row?.max_seq ?? "0");
  const noActiveTx = Boolean(row?.no_active_tx);
  if (noActiveTx) {
    return {
      safeMinSeq: maxSeq,
      seenSeqs: new Set(),
    };
  }
  const seenSeqs = new Set();
  for (const s of row?.visible_ext_seqs ?? []) {
    seenSeqs.add(BigInt(s));
  }
  return {
    safeMinSeq: 0n,
    seenSeqs,
  };
}

function normalizeExternalCursor(cursorOrSeq, extraSeenSeqs) {
  let safeMinSeq = 0n;
  const seenSeqs = new Set();
  if (cursorOrSeq && typeof cursorOrSeq === "object" && "safeMinSeq" in cursorOrSeq) {
    safeMinSeq = BigInt(cursorOrSeq.safeMinSeq ?? 0n);
    for (const s of cursorOrSeq.seenSeqs ?? []) {
      seenSeqs.add(BigInt(s));
    }
  } else if (cursorOrSeq !== null && cursorOrSeq !== undefined) {
    safeMinSeq = BigInt(cursorOrSeq);
  }
  if (extraSeenSeqs) {
    for (const s of extraSeenSeqs) {
      seenSeqs.add(BigInt(s));
    }
  }
  return { safeMinSeq, seenSeqs };
}

/**
 * Commit-safe poll for unattributed external concurrent writer journal rows.
 * Only advances `safeMinSeq` when `pg_snapshot_xmin = pg_snapshot_xmax` (zero
 * overlapping write transactions in flight in the query's MVCC snapshot), and
 * tracks emitted `seq`s in `seenSeqs` while concurrent writers remain open so
 * lower-sequence late-committing transactions are never missed or duplicated.
 */
export async function readExternalConcurrentJournal(
  queryable,
  { afterSeq = null, cursor = null, seenSeqs = null, auditSchema = DEFAULT_AUDIT_SCHEMA } = {},
) {
  assertSafePgIdentifier(auditSchema, "auditSchema");
  const qAudit = quoteIdent(auditSchema);
  const norm = normalizeExternalCursor(cursor ?? afterSeq ?? 0n, seenSeqs);
  const seenArray = Array.from(norm.seenSeqs, (s) => s.toString());

  const res = await queryable.query(
    `
    WITH snap AS (
      SELECT
        (pg_snapshot_xmin(pg_current_snapshot()) = pg_snapshot_xmax(pg_current_snapshot())) AS no_active_tx,
        COALESCE((SELECT MAX(seq) FROM ${qAudit}.tx_journal), 0) AS max_visible_seq
    )
    SELECT
      snap.no_active_tx,
      snap.max_visible_seq::text AS max_visible_seq,
      j.seq::text AS seq,
      j.pg_xid,
      j.backend_pid,
      j.table_schema,
      j.table_name,
      j.op,
      j.pk_columns,
      j.pk_digest,
      j.old_pk_digest,
      j.pk_changed,
      j.changed_columns,
      j.trigger_depth,
      (EXTRACT(EPOCH FROM j.recorded_at) * 1000000000)::bigint::text AS recorded_unix_ns
    FROM snap
    LEFT JOIN ${qAudit}.tx_journal j
      ON j.seq > $1::bigint
     AND j.bdev_tx_id IS NULL
     AND j.bdev_run_id IS NULL
     AND NOT (j.seq = ANY($2::bigint[]))
    ORDER BY j.seq ASC
    `,
    [norm.safeMinSeq.toString(), seenArray],
  );

  const first = res.rows[0];
  const noActiveTx = Boolean(first?.no_active_tx);
  const maxVisibleSeq = BigInt(first?.max_visible_seq ?? norm.safeMinSeq.toString());
  const rows = res.rows.filter((r) => r.seq !== null && r.seq !== undefined);

  const nextSeen = new Set(norm.seenSeqs);
  let nextSafeMinSeq = norm.safeMinSeq;
  for (const row of rows) {
    nextSeen.add(BigInt(row.seq));
  }

  if (noActiveTx && maxVisibleSeq >= nextSafeMinSeq) {
    nextSafeMinSeq = maxVisibleSeq;
    for (const s of Array.from(nextSeen)) {
      if (s <= nextSafeMinSeq) {
        nextSeen.delete(s);
      }
    }
  }

  const nextCursor = {
    safeMinSeq: nextSafeMinSeq,
    seenSeqs: nextSeen,
  };

  return {
    rows,
    nextWatermark: nextSafeMinSeq,
    nextCursor,
  };
}
