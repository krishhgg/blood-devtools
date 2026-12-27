import { createHash } from "node:crypto";

export const SQLITE_CHANGESET_FORMAT = "changeset";
export const SQLITE_PATCHSET_FORMAT = "patchset";

export const SQLITE_HEADER_CHANGESET = 0x54; // 'T'
export const SQLITE_HEADER_PATCHSET = 0x50; // 'P'

export const SQLITE_OP_DELETE = 9; // 0x09 SQLITE_DELETE
export const SQLITE_OP_INSERT = 18; // 0x12 SQLITE_INSERT
export const SQLITE_OP_UPDATE = 23; // 0x17 SQLITE_UPDATE

export const SQLITE_VAL_UNDEFINED = 0;
export const SQLITE_VAL_INTEGER = 1;
export const SQLITE_VAL_FLOAT = 2;
export const SQLITE_VAL_TEXT = 3;
export const SQLITE_VAL_BLOB = 4;
export const SQLITE_VAL_NULL = 5;

const MAX_SQLITE_COLUMNS = 32767;
const DEFAULT_MAX_TABLES = 1024;
const DEFAULT_MAX_CHANGES = 1_000_000;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_DECODER_LOSSY = new TextDecoder("utf-8", { fatal: false });
const UTF8_ENCODER = new TextEncoder();

export class SqliteChangesetDecodeError extends Error {
  constructor(code, message, offset = 0) {
    super(`${code} at byte offset ${offset}: ${message}`);
    this.name = "SqliteChangesetDecodeError";
    this.code = code;
    this.offset = offset;
  }
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new SqliteChangesetDecodeError(
    "INVALID_INPUT",
    "expected Uint8Array, Buffer, or ArrayBuffer",
    0,
  );
}

/**
 * Decodes a SQLite big-endian Huffman varint (1..9 bytes) as an exact BigInt.
 * Bytes 0..7 contribute 7 bits each while MSB (0x80) is set; byte 8 uses all 8 bits.
 */
export function readSqliteVarint(bytes, offset) {
  if (offset >= bytes.byteLength) {
    throw new SqliteChangesetDecodeError(
      "TRUNCATED_VARINT",
      "unexpected end of buffer reading varint",
      offset,
    );
  }

  let acc = 0n;
  for (let i = 0; i < 8; i += 1) {
    if (offset + i >= bytes.byteLength) {
      throw new SqliteChangesetDecodeError(
        "TRUNCATED_VARINT",
        "unexpected end of buffer inside varint",
        offset + i,
      );
    }
    const b = bytes[offset + i];
    acc = (acc << 7n) | BigInt(b & 0x7f);
    if ((b & 0x80) === 0) {
      return { value: acc, nextOffset: offset + i + 1 };
    }
  }

  if (offset + 8 >= bytes.byteLength) {
    throw new SqliteChangesetDecodeError(
      "TRUNCATED_VARINT",
      "unexpected end of buffer reading 9th varint byte",
      offset + 8,
    );
  }
  const b8 = bytes[offset + 8];
  acc = (acc << 8n) | BigInt(b8);
  return { value: acc, nextOffset: offset + 9 };
}

/**
 * Encodes an unsigned integer (number or BigInt in 0..2^64-1) as a SQLite varint.
 */
export function encodeSqliteVarint(input) {
  let v = typeof input === "bigint" ? input : BigInt(input);
  if (v < 0n || v > 0xffffffffffffffffn) {
    throw new RangeError(`SQLite varint out of u64 range: ${input}`);
  }
  if (v <= 0x7fn) {
    return Uint8Array.of(Number(v));
  }
  if (v > 0x00ffffffffffffffn) {
    const out = new Uint8Array(9);
    out[8] = Number(v & 0xffn);
    v >>= 8n;
    for (let i = 7; i >= 0; i -= 1) {
      out[i] = Number(v & 0x7fn) | 0x80;
      v >>= 7n;
    }
    return out;
  }
  const chunks = [];
  chunks.push(Number(v & 0x7fn));
  v >>= 7n;
  while (v > 0n) {
    chunks.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  chunks.reverse();
  return Uint8Array.from(chunks);
}

/**
 * Computes a SHA-256 contract digest (`sha256:<64 hex>`) for raw BLOB bytes
 * without retaining or returning raw bytes.
 */
export function digestSqliteBlob(bytes) {
  const u8 = toUint8Array(bytes);
  return `sha256:${createHash("sha256").update(u8).digest("hex")}`;
}

function float64ToBigUint64Bits(num) {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setFloat64(0, num, false);
  return view.getBigUint64(0, false);
}

function int64ToBigEndianBytes(bigVal) {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  view.setBigInt64(0, bigVal, false);
  return buf;
}

function uint64ToBigEndianBytes(bigVal) {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, bigVal, false);
  return buf;
}

function uint32ToBigEndianBytes(num) {
  const buf = new Uint8Array(4);
  const view = new DataView(buf.buffer);
  view.setUint32(0, num >>> 0, false);
  return buf;
}

function updateHashWithString(hash, text) {
  const utf8 = UTF8_ENCODER.encode(text);
  hash.update(uint64ToBigEndianBytes(BigInt(utf8.byteLength)));
  hash.update(utf8);
}

function updateHashWithSqliteValue(hash, val) {
  if (!val || val.type === "undefined") {
    hash.update(Uint8Array.of(SQLITE_VAL_UNDEFINED));
    return;
  }
  switch (val.type) {
    case "integer": {
      hash.update(Uint8Array.of(SQLITE_VAL_INTEGER));
      hash.update(int64ToBigEndianBytes(val.value));
      return;
    }
    case "float": {
      hash.update(Uint8Array.of(SQLITE_VAL_FLOAT));
      const bits =
        typeof val.bits === "bigint" ? val.bits : float64ToBigUint64Bits(Number(val.value));
      hash.update(uint64ToBigEndianBytes(bits));
      return;
    }
    case "text": {
      hash.update(Uint8Array.of(SQLITE_VAL_TEXT));
      updateHashWithString(hash, String(val.value));
      return;
    }
    case "blob": {
      hash.update(Uint8Array.of(SQLITE_VAL_BLOB));
      hash.update(uint64ToBigEndianBytes(BigInt(val.byteLength ?? 0)));
      updateHashWithString(hash, String(val.digest));
      return;
    }
    case "null": {
      hash.update(Uint8Array.of(SQLITE_VAL_NULL));
      return;
    }
    default: {
      hash.update(Uint8Array.of(SQLITE_VAL_UNDEFINED));
    }
  }
}

/**
 * Converts a JavaScript value returned from `node:sqlite` (with `setReadBigInts(true)`)
 * into a normalized decoded SQLite value. BLOBs are immediately hashed so raw bytes
 * are never retained.
 */
export function sqliteValueFromJs(jsVal) {
  if (jsVal === null || jsVal === undefined) {
    return { type: "null", value: null };
  }
  if (typeof jsVal === "bigint") {
    return { type: "integer", value: jsVal, text: jsVal.toString() };
  }
  if (typeof jsVal === "number") {
    const bits = float64ToBigUint64Bits(jsVal);
    return {
      type: "float",
      value: jsVal,
      bits,
      bitsHex: bits.toString(16).padStart(16, "0"),
    };
  }
  if (typeof jsVal === "string") {
    return {
      type: "text",
      value: jsVal,
      byteLength: Buffer.byteLength(jsVal, "utf8"),
    };
  }
  if (jsVal instanceof Uint8Array || ArrayBuffer.isView(jsVal) || jsVal instanceof ArrayBuffer) {
    const u8 = toUint8Array(jsVal);
    return {
      type: "blob",
      digest: digestSqliteBlob(u8),
      byteLength: u8.byteLength,
    };
  }
  if (typeof jsVal === "boolean") {
    const bi = jsVal ? 1n : 0n;
    return { type: "integer", value: bi, text: bi.toString() };
  }
  const str = String(jsVal);
  return {
    type: "text",
    value: str,
    byteLength: Buffer.byteLength(str, "utf8"),
  };
}

function float64FromBigUint64Bits(bits) {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setBigUint64(0, bits, false);
  return view.getFloat64(0, false);
}

/**
 * Converts a typed tuple captured by a `TEMP` trigger (including lossless
 * IEEE-754 `real_bits` and pre-hashed `blob_digest` tuples) into the exact
 * same normalized SQLite value representation as binary changesets.
 */
export function sqliteValueFromTriggerTuple(tuple) {
  if (!Array.isArray(tuple) || tuple.length < 2) {
    return { type: "null", value: null };
  }
  const [kind, raw, extra] = tuple;
  switch (kind) {
    case "null":
      return { type: "null", value: null };
    case "integer": {
      const bi = BigInt(raw);
      return { type: "integer", value: bi, text: bi.toString() };
    }
    case "real_bits": {
      const hex = String(raw).padStart(16, "0");
      const bits = BigInt(`0x${hex}`);
      const num = float64FromBigUint64Bits(bits);
      return {
        type: "float",
        value: num,
        bits,
        bitsHex: hex,
      };
    }
    case "real": {
      const num = Number(raw);
      const bits = float64ToBigUint64Bits(num);
      return {
        type: "float",
        value: num,
        bits,
        bitsHex: bits.toString(16).padStart(16, "0"),
      };
    }
    case "redacted": {
      return {
        type: "redacted",
        value: null,
        redacted: true,
      };
    }
    case "text": {
      const text = raw === null || raw === undefined ? "" : String(raw);
      return {
        type: "text",
        value: text,
        byteLength: Buffer.byteLength(text, "utf8"),
        redacted: Boolean(extra),
      };
    }
    case "blob_digest": {
      return {
        type: "blob",
        digest: String(raw),
        byteLength: Number(extra ?? 0),
      };
    }
    case "blob": {
      const hex = typeof raw === "string" ? raw : "";
      const bytes = hex.length > 0 ? Buffer.from(hex, "hex") : Buffer.alloc(0);
      return {
        type: "blob",
        digest: digestSqliteBlob(bytes),
        byteLength: bytes.byteLength,
      };
    }
    default:
      return { type: "null", value: null };
  }
}

/**
 * Computes a canonical collision-resistant SHA-256 primary-key digest
 * (`sha256:<64 hex>`) shared identically across binary changesets, TEMP triggers,
 * and noncausal snapshot diffs.
 */
export function computePrimaryKeyDigest(tableName, pkValues) {
  const hash = createHash("sha256");
  hash.update("bdev.sqlite.pk.v1\0");
  updateHashWithString(hash, String(tableName));
  hash.update(uint32ToBigEndianBytes(pkValues.length));
  for (const val of pkValues) {
    updateHashWithSqliteValue(hash, val);
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Computes a canonical SHA-256 content digest over all column names and typed
 * values in a row (for digest-only snapshot diffing without persisting raw data).
 */
export function computeRowContentDigest(tableName, columnNames, columnValues) {
  const hash = createHash("sha256");
  hash.update("bdev.sqlite.row.v1\0");
  updateHashWithString(hash, String(tableName));
  const count = Math.min(columnNames.length, columnValues.length);
  hash.update(uint32ToBigEndianBytes(count));
  for (let i = 0; i < count; i += 1) {
    updateHashWithString(hash, String(columnNames[i]));
    updateHashWithSqliteValue(hash, columnValues[i]);
  }
  return `sha256:${hash.digest("hex")}`;
}

export function sqliteValuesEqual(a, b) {
  if (!a || !b) {
    return a === b;
  }
  if (a.type !== b.type) {
    return false;
  }
  switch (a.type) {
    case "undefined":
    case "null":
      return true;
    case "integer":
      return a.value === b.value;
    case "float": {
      const ba = typeof a.bits === "bigint" ? a.bits : float64ToBigUint64Bits(Number(a.value));
      const bb = typeof b.bits === "bigint" ? b.bits : float64ToBigUint64Bits(Number(b.value));
      return ba === bb;
    }
    case "text":
      return a.value === b.value;
    case "blob":
      return a.byteLength === b.byteLength && a.digest === b.digest;
    default:
      return false;
  }
}

function readEncodedValue(bytes, view, offset) {
  if (offset >= bytes.byteLength) {
    throw new SqliteChangesetDecodeError(
      "TRUNCATED_VALUE",
      "unexpected end of buffer reading value type tag",
      offset,
    );
  }
  const tag = bytes[offset];
  let cursor = offset + 1;

  switch (tag) {
    case SQLITE_VAL_UNDEFINED:
      return { value: { type: "undefined" }, nextOffset: cursor };

    case SQLITE_VAL_INTEGER: {
      if (cursor + 8 > bytes.byteLength) {
        throw new SqliteChangesetDecodeError(
          "TRUNCATED_INTEGER",
          "need 8 bytes for big-endian int64",
          cursor,
        );
      }
      const bi = view.getBigInt64(cursor, false);
      return {
        value: { type: "integer", value: bi, text: bi.toString() },
        nextOffset: cursor + 8,
      };
    }

    case SQLITE_VAL_FLOAT: {
      if (cursor + 8 > bytes.byteLength) {
        throw new SqliteChangesetDecodeError(
          "TRUNCATED_FLOAT",
          "need 8 bytes for big-endian IEEE-754 float64",
          cursor,
        );
      }
      const bits = view.getBigUint64(cursor, false);
      const num = view.getFloat64(cursor, false);
      return {
        value: {
          type: "float",
          value: num,
          bits,
          bitsHex: bits.toString(16).padStart(16, "0"),
        },
        nextOffset: cursor + 8,
      };
    }

    case SQLITE_VAL_TEXT: {
      const lenRes = readSqliteVarint(bytes, cursor);
      cursor = lenRes.nextOffset;
      if (lenRes.value > BigInt(bytes.byteLength - cursor)) {
        throw new SqliteChangesetDecodeError(
          "TRUNCATED_TEXT",
          `TEXT length ${lenRes.value} exceeds remaining ${bytes.byteLength - cursor} bytes`,
          cursor,
        );
      }
      const byteLen = Number(lenRes.value);
      const slice = bytes.subarray(cursor, cursor + byteLen);
      let text;
      try {
        text = UTF8_DECODER.decode(slice);
      } catch {
        text = UTF8_DECODER_LOSSY.decode(slice);
      }
      return {
        value: { type: "text", value: text, byteLength: byteLen },
        nextOffset: cursor + byteLen,
      };
    }

    case SQLITE_VAL_BLOB: {
      const lenRes = readSqliteVarint(bytes, cursor);
      cursor = lenRes.nextOffset;
      if (lenRes.value > BigInt(bytes.byteLength - cursor)) {
        throw new SqliteChangesetDecodeError(
          "TRUNCATED_BLOB",
          `BLOB length ${lenRes.value} exceeds remaining ${bytes.byteLength - cursor} bytes`,
          cursor,
        );
      }
      const byteLen = Number(lenRes.value);
      const slice = bytes.subarray(cursor, cursor + byteLen);
      // Hash immediately and discard raw bytes so binary payloads cannot leak.
      const digest = digestSqliteBlob(slice);
      return {
        value: { type: "blob", digest, byteLength: byteLen },
        nextOffset: cursor + byteLen,
      };
    }

    case SQLITE_VAL_NULL:
      return { value: { type: "null", value: null }, nextOffset: cursor };

    default:
      throw new SqliteChangesetDecodeError(
        "INVALID_VALUE_TAG",
        `unknown SQLite value type tag 0x${tag.toString(16)}`,
        offset,
      );
  }
}

function readValueArray(bytes, view, offset, count) {
  const values = new Array(count);
  let cursor = offset;
  for (let i = 0; i < count; i += 1) {
    const res = readEncodedValue(bytes, view, cursor);
    values[i] = res.value;
    cursor = res.nextOffset;
  }
  return { values, nextOffset: cursor };
}

function lookupTableColumnNames(tableSchemas, tableName, columnCount) {
  if (!tableSchemas) {
    return null;
  }
  let meta = null;
  if (tableSchemas instanceof Map) {
    meta = tableSchemas.get(tableName) ?? null;
  } else if (typeof tableSchemas === "object") {
    meta = Object.prototype.hasOwnProperty.call(tableSchemas, tableName)
      ? tableSchemas[tableName]
      : null;
  }
  if (!meta) {
    return null;
  }
  const cols = Array.isArray(meta) ? meta : Array.isArray(meta.columns) ? meta.columns : null;
  if (!cols || cols.length < columnCount) {
    return null;
  }
  return cols.slice(0, columnCount).map((c) => (typeof c === "string" ? c : String(c.name ?? "")));
}

function resolveColumnName(columnNames, index) {
  if (columnNames && typeof columnNames[index] === "string" && columnNames[index].length > 0) {
    return columnNames[index];
  }
  return `col_${index}`;
}

/**
 * Decodes a raw SQLite Session Extension binary changeset (`'T'`) or patchset (`'P'`)
 * with zero external dependencies.
 *
 * Guarantees:
 * - `INTEGER` values decode as exact signed 64-bit `BigInt` (`±2^63-1`, zero float rounding).
 * - `BLOB` values are immediately SHA-256 digested without retaining raw bytes.
 * - Composite PK declaration order (`pkOrderedIndices`) and table column order
 *   (`pkColumnIndices`, required for patchset DELETE) are both preserved.
 * - Nullable PKs, `WITHOUT ROWID` tables, indirect trigger/FK changes, and direct
 *   PK-change updates are handled explicitly.
 */
export function decodeSqliteChangeset(input, options = {}) {
  const bytes = toUint8Array(input);
  const maxTables = options.maxTables ?? DEFAULT_MAX_TABLES;
  const maxChanges = options.maxChanges ?? DEFAULT_MAX_CHANGES;
  const tableSchemas = options.tableSchemas ?? null;

  if (bytes.byteLength === 0) {
    return {
      format: "empty",
      byteLength: 0,
      tables: [],
      changes: [],
    };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let streamFormat = null;
  const tables = [];
  const changes = [];

  while (offset < bytes.byteLength) {
    if (tables.length >= maxTables) {
      throw new SqliteChangesetDecodeError(
        "TOO_MANY_TABLES",
        `changeset exceeds maxTables limit (${maxTables})`,
        offset,
      );
    }

    const headerByte = bytes[offset];
    let tableFormat;
    if (headerByte === SQLITE_HEADER_CHANGESET) {
      tableFormat = SQLITE_CHANGESET_FORMAT;
    } else if (headerByte === SQLITE_HEADER_PATCHSET) {
      tableFormat = SQLITE_PATCHSET_FORMAT;
    } else {
      throw new SqliteChangesetDecodeError(
        "INVALID_TABLE_HEADER",
        `expected table header 0x54 ('T') or 0x50 ('P'), got 0x${headerByte.toString(16)}`,
        offset,
      );
    }
    if (streamFormat === null) {
      streamFormat = tableFormat;
    } else if (streamFormat !== tableFormat) {
      throw new SqliteChangesetDecodeError(
        "MIXED_STREAM_FORMAT",
        `mixed ${streamFormat} and ${tableFormat} headers in a single stream`,
        offset,
      );
    }
    offset += 1;

    const colCountRes = readSqliteVarint(bytes, offset);
    offset = colCountRes.nextOffset;
    if (colCountRes.value < 1n || colCountRes.value > BigInt(MAX_SQLITE_COLUMNS)) {
      throw new SqliteChangesetDecodeError(
        "INVALID_COLUMN_COUNT",
        `column count ${colCountRes.value} outside valid range 1..${MAX_SQLITE_COLUMNS}`,
        offset,
      );
    }
    const columnCount = Number(colCountRes.value);

    if (offset + columnCount > bytes.byteLength) {
      throw new SqliteChangesetDecodeError(
        "TRUNCATED_PK_FLAGS",
        `need ${columnCount} PK flag bytes`,
        offset,
      );
    }
    const pkFlags = new Array(columnCount);
    const pkColumnIndices = [];
    for (let i = 0; i < columnCount; i += 1) {
      const flag = bytes[offset + i];
      pkFlags[i] = flag;
      if (flag !== 0) {
        pkColumnIndices.push(i);
      }
    }
    offset += columnCount;

    const pkOrderedIndices = [...pkColumnIndices].sort((a, b) => {
      if (pkFlags[a] !== pkFlags[b]) {
        return pkFlags[a] - pkFlags[b];
      }
      return a - b;
    });

    // Read NUL-terminated UTF-8 table name.
    let nulIdx = -1;
    for (let i = offset; i < bytes.byteLength; i += 1) {
      if (bytes[i] === 0) {
        nulIdx = i;
        break;
      }
    }
    if (nulIdx === -1) {
      throw new SqliteChangesetDecodeError(
        "TRUNCATED_TABLE_NAME",
        "unterminated NUL-delimited table name",
        offset,
      );
    }
    if (nulIdx === offset) {
      throw new SqliteChangesetDecodeError(
        "EMPTY_TABLE_NAME",
        "table name cannot be empty",
        offset,
      );
    }
    let tableName;
    try {
      tableName = UTF8_DECODER.decode(bytes.subarray(offset, nulIdx));
    } catch {
      throw new SqliteChangesetDecodeError(
        "INVALID_TABLE_NAME_UTF8",
        "table name is not valid UTF-8",
        offset,
      );
    }
    offset = nulIdx + 1;

    const columnNames = lookupTableColumnNames(tableSchemas, tableName, columnCount);
    const primaryKeyColumns = pkOrderedIndices.map((idx) => resolveColumnName(columnNames, idx));

    let tableChangeCount = 0;

    while (offset < bytes.byteLength) {
      const nextByte = bytes[offset];
      if (nextByte === SQLITE_HEADER_CHANGESET || nextByte === SQLITE_HEADER_PATCHSET) {
        break;
      }
      if (changes.length >= maxChanges) {
        throw new SqliteChangesetDecodeError(
          "TOO_MANY_CHANGES",
          `changeset exceeds maxChanges limit (${maxChanges})`,
          offset,
        );
      }

      const opcodeOffset = offset;
      const opcode = bytes[offset];
      offset += 1;

      let operation;
      if (opcode === SQLITE_OP_INSERT) {
        operation = "insert";
      } else if (opcode === SQLITE_OP_DELETE) {
        operation = "delete";
      } else if (opcode === SQLITE_OP_UPDATE) {
        operation = "update";
      } else {
        throw new SqliteChangesetDecodeError(
          "INVALID_OPCODE",
          `unknown changeset opcode 0x${opcode.toString(16)}`,
          opcodeOffset,
        );
      }

      if (offset >= bytes.byteLength) {
        throw new SqliteChangesetDecodeError(
          "TRUNCATED_INDIRECT_FLAG",
          "unexpected end of buffer reading indirect flag",
          offset,
        );
      }
      const indirectByte = bytes[offset];
      if (indirectByte !== 0 && indirectByte !== 1) {
        throw new SqliteChangesetDecodeError(
          "INVALID_INDIRECT_FLAG",
          `indirect flag must be 0 or 1, got ${indirectByte}`,
          offset,
        );
      }
      const indirect = indirectByte === 1;
      offset += 1;

      let oldValues = null;
      let newValues = null;

      if (operation === "insert") {
        const res = readValueArray(bytes, view, offset, columnCount);
        newValues = res.values;
        offset = res.nextOffset;
      } else if (operation === "delete") {
        if (tableFormat === SQLITE_PATCHSET_FORMAT) {
          // Patchset DELETE encodes ONLY PK columns in table column order.
          const pkRes = readValueArray(bytes, view, offset, pkColumnIndices.length);
          offset = pkRes.nextOffset;
          oldValues = Array.from({ length: columnCount }, () => ({ type: "undefined" }));
          for (let k = 0; k < pkColumnIndices.length; k += 1) {
            oldValues[pkColumnIndices[k]] = pkRes.values[k];
          }
        } else {
          const res = readValueArray(bytes, view, offset, columnCount);
          oldValues = res.values;
          offset = res.nextOffset;
        }
      } else {
        // UPDATE
        if (tableFormat === SQLITE_PATCHSET_FORMAT) {
          // Patchset UPDATE encodes a single value array: PK slots hold PK values,
          // modified non-PK slots hold NEW values, unmodified slots are undefined.
          const res = readValueArray(bytes, view, offset, columnCount);
          offset = res.nextOffset;
          oldValues = Array.from({ length: columnCount }, () => ({ type: "undefined" }));
          newValues = Array.from({ length: columnCount }, () => ({ type: "undefined" }));
          for (let i = 0; i < columnCount; i += 1) {
            if (pkFlags[i] !== 0) {
              oldValues[i] = res.values[i];
            } else if (res.values[i].type !== "undefined") {
              newValues[i] = res.values[i];
            }
          }
        } else {
          const oldRes = readValueArray(bytes, view, offset, columnCount);
          oldValues = oldRes.values;
          offset = oldRes.nextOffset;
          const newRes = readValueArray(bytes, view, offset, columnCount);
          newValues = newRes.values;
          offset = newRes.nextOffset;
        }
      }

      // Extract PK values and detect any direct PK mutation in UPDATE records.
      let primaryKeyValues = [];
      let primaryKeyChanged = false;
      let oldPrimaryKeyDigest = null;

      if (operation === "insert") {
        primaryKeyValues = pkOrderedIndices.map((idx) => newValues[idx]);
      } else if (operation === "delete") {
        primaryKeyValues = pkOrderedIndices.map((idx) => oldValues[idx]);
      } else {
        const oldPkValues = pkOrderedIndices.map((idx) => oldValues[idx]);
        const newPkValues = pkOrderedIndices.map((idx) =>
          newValues[idx] && newValues[idx].type !== "undefined" ? newValues[idx] : oldValues[idx],
        );
        let pkMutated = false;
        for (let k = 0; k < pkOrderedIndices.length; k += 1) {
          if (!sqliteValuesEqual(oldPkValues[k], newPkValues[k])) {
            pkMutated = true;
            break;
          }
        }
        if (pkMutated) {
          primaryKeyChanged = true;
          oldPrimaryKeyDigest = computePrimaryKeyDigest(tableName, oldPkValues);
          primaryKeyValues = newPkValues;
        } else {
          primaryKeyValues = oldPkValues;
        }
      }

      const primaryKeyDigest = computePrimaryKeyDigest(tableName, primaryKeyValues);
      const hasNullPrimaryKey = primaryKeyValues.some((v) => v && v.type === "null");

      const changedColumnIndices = [];
      if (operation === "insert") {
        for (let i = 0; i < columnCount; i += 1) {
          if (newValues[i] && newValues[i].type !== "undefined") {
            changedColumnIndices.push(i);
          }
        }
      } else if (operation === "delete") {
        for (let i = 0; i < columnCount; i += 1) {
          if (oldValues[i] && oldValues[i].type !== "undefined") {
            changedColumnIndices.push(i);
          }
        }
      } else {
        for (let i = 0; i < columnCount; i += 1) {
          if (newValues[i] && newValues[i].type !== "undefined") {
            changedColumnIndices.push(i);
          }
        }
      }
      const changedColumns = changedColumnIndices.map((idx) => resolveColumnName(columnNames, idx));

      changes.push({
        table: tableName,
        format: tableFormat,
        operation,
        opcode,
        indirect,
        columnCount,
        pkFlags: [...pkFlags],
        pkColumnIndices: [...pkColumnIndices],
        pkOrderedIndices: [...pkOrderedIndices],
        primaryKeyColumns: [...primaryKeyColumns],
        primaryKeyValues,
        primaryKeyDigest,
        primaryKeyChanged,
        oldPrimaryKeyDigest,
        hasNullPrimaryKey,
        changedColumnIndices,
        changedColumns,
        oldValues,
        newValues,
      });
      tableChangeCount += 1;
    }

    tables.push({
      table: tableName,
      format: tableFormat,
      columnCount,
      pkFlags,
      pkColumnIndices,
      pkOrderedIndices,
      columnNames,
      primaryKeyColumns,
      changeCount: tableChangeCount,
    });
  }

  return {
    format: streamFormat ?? "empty",
    byteLength: bytes.byteLength,
    tables,
    changes,
  };
}
