// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * An in-memory `POST /_plugins/_ppl` for the unit tests: it runs the subset of PPL the retriever
 * sends (source, where, eval, stats, sort, head, fields) over the same span documents as
 * fakeSearch(), so DSL and PPL reads can be compared on one data set. Times are PPL strings
 * (`YYYY-MM-DD HH:MM:SS.nnnnnnnnn`), which compare as the times; `stats min / max` of a time
 * keeps the millisecond, as OpenSearch aggregates. `sizeLimit` caps the rows of every response,
 * as plugins.query.size_limit does (silently).
 */

type Doc = Record<string, unknown>;
type Row = Record<string, unknown>;

/** An ISO time (Z, with up to 9 digits) as a PPL time string with 9 digits. */
function pplTime(value: unknown): unknown {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(String(value ?? ''));
  return m ? `${m[1]} ${m[2]}.${(m[3] ?? '').padEnd(9, '0')}` : value;
}

/** A span document as a flat PPL row (dotted columns). */
function rowOf(doc: Doc): Row {
  const row: Row = {};
  const put = (prefix: string, value: unknown) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value as Doc)) put(prefix ? `${prefix}.${k}` : k, v);
    } else row[prefix] = value;
  };
  for (const [k, v] of Object.entries(doc)) put(k, k === 'startTime' || k === 'endTime' ? pplTime(v) : v);
  return row;
}

/** Split `text` on `sep` outside quotes and parentheses. */
function splitTop(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && text.startsWith(sep, i)) {
      parts.push(text.slice(start, i));
      start = i + sep.length;
      i += sep.length - 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim());
}

/** A PPL literal or column reference. */
function valueIn(row: Row, token: string): unknown {
  const t = token.trim();
  if (/^'.*'$/s.test(t)) return t.slice(1, -1).replace(/\\(.)/g, '$1');
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === 'true' || t === 'false') return t === 'true';
  const name = t.replace(/^`|`$/g, '');
  return row[name];
}

/** Conditions parsed once: a query's condition is checked on every row. */
const compiled = new Map<string, (row: Row) => boolean>();

/** Whether `row` meets a PPL condition of the subset the retriever writes. */
function holds(row: Row, cond: string): boolean {
  let test = compiled.get(cond);
  if (!test) {
    test = compile(cond);
    compiled.set(cond, test);
  }
  return test(row);
}

function compile(cond: string): (row: Row) => boolean {
  const c = cond.trim();
  const ors = splitTop(c, ' or ');
  if (ors.length > 1) {
    const parts = ors.map(compile);
    return (row) => parts.some((p) => p(row));
  }
  const ands = splitTop(c, ' and ');
  if (ands.length > 1) {
    const parts = ands.map(compile);
    return (row) => parts.every((p) => p(row));
  }
  if (c.startsWith('(') && c.endsWith(')')) return compile(c.slice(1, -1));
  let m = /^isnotnull\((.+)\)$/.exec(c);
  if (m) {
    const t = m[1];
    return (row) => valueIn(row, t) !== undefined && valueIn(row, t) !== null;
  }
  m = /^isnull\((.+)\)$/.exec(c);
  if (m) {
    const t = m[1];
    return (row) => valueIn(row, t) === undefined || valueIn(row, t) === null;
  }
  m = /^(\S+) in \((.*)\)$/s.exec(c);
  if (m) {
    const t = m[1];
    const values = new Set(splitTop(m[2], ',').map((x) => valueIn({}, x)));
    return (row) => values.has(valueIn(row, t));
  }
  m = /^(\S+) (>=|<=|!=|=|<|>) (.+)$/s.exec(c);
  if (!m) throw new Error(`fake PPL: cannot read the condition ${c}`);
  const [, l, op, r] = m;
  return (row) => {
    const left = valueIn(row, l);
    const right = valueIn(row, r);
    if (left === undefined || left === null) return false;
    const [a, b] = typeof right === 'number' ? [Number(left), right] : [String(left), String(right)];
    switch (op) {
      case '=':
        return a === b;
      case '!=':
        return a !== b;
      case '<':
        return a < b;
      case '>':
        return a > b;
      case '<=':
        return a <= b;
      default:
        return a >= b;
    }
  };
}

/** A time string cut to the millisecond (what aggregations keep). */
const toMillis = (v: unknown) => (typeof v === 'string' && /^\d{4}-/.test(v) ? v.slice(0, 23) : v);

/** Run one PPL query over `docs`. */
export function runPpl(docs: Doc[], query: string, sizeLimit = 10_000, subMillisecond = false): { schema: Array<{ name: string }>; datarows: unknown[][] } {
  const [source, ...commands] = splitTop(query, ' | ');
  if (!source.startsWith('source=')) throw new Error(`fake PPL: ${query}`);
  let rows: Row[] = docs.map(rowOf);
  let columns: string[] | undefined;
  for (const command of commands) {
    let m: RegExpExecArray | null;
    if (command.startsWith('where ')) {
      rows = rows.filter((r) => holds(r, command.slice(6)));
    } else if ((m = /^eval (\w+) = cast\((\S+) as string\)$/.exec(command))) {
      const [, name, field] = m;
      rows = rows.map((r) => ({ ...r, [name]: r[field] }));
      if (columns) columns = [...columns, name];
    } else if ((m = /^eval (\w+) = substring\(date_format\((\w+), '%Y-%m-%d %H:%i:%s\.%f'\), 1, 23\)$/.exec(command))) {
      // date_format with %f gives 6 fraction digits; the first 23 characters are the millisecond.
      const [, name, field] = m;
      rows = rows.map((r) => ({ ...r, [name]: r[field] === null || r[field] === undefined ? null : String(r[field]).padEnd(26, '0').slice(0, 23) }));
      if (columns) columns = [...columns, name];
    } else if ((m = /^eval (\w+) = (`[^`]+`|\w+)$/.exec(command))) {
      const [, name, field] = m;
      rows = rows.map((r) => ({ ...r, [name]: valueIn(r, field) }));
      if (columns) columns = [...columns, name];
    } else if ((m = /^stats ((?:(?:min|max|count)\([^)]*\) as \w+(?:, )?)+) by (.+)$/.exec(command))) {
      const [, list, by] = m;
      const fns = [...list.matchAll(/(min|max|count)\(([^)]*)\) as (\w+)/g)].map(([, fn, field, name]) => ({ fn, field, name }));
      const keys = by.split(',').map((k) => k.trim().replace(/^`|`$/g, ''));
      const groups = new Map<string, Row[]>();
      // A missing group value is a group of its own (null), as in PPL.
      for (const r of rows) {
        const id = JSON.stringify(keys.map((k) => r[k]));
        groups.set(id, [...(groups.get(id) ?? []), r]);
      }
      rows = [...groups.values()].map((group) => {
        const out: Row = Object.fromEntries(keys.map((k) => [k, group[0][k]]));
        for (const { fn, field, name } of fns) {
          if (fn === 'count') out[name] = group.length;
          else {
            const values = group.map((r) => r[field]).filter((v) => v !== undefined && v !== null).map(String).sort();
            const v = values.length === 0 ? null : fn === 'min' ? values[0] : values[values.length - 1];
            // OpenSearch aggregates times to the millisecond; `subMillisecond` keeps more, as an engine might.
            out[name] = subMillisecond ? v : toMillis(v);
          }
        }
        return out;
      });
      columns = [...fns.map((f) => f.name), ...keys];
    } else if (command.startsWith('sort ')) {
      const keys = command.slice(5).split(',').map((k) => {
        const t = k.trim();
        return t.startsWith('- ') ? { name: t.slice(2), desc: true } : { name: t, desc: false };
      });
      rows = [...rows].sort((x, y) => {
        for (const k of keys) {
          const a = String(x[k.name] ?? '');
          const b = String(y[k.name] ?? '');
          if (a !== b) return (a < b ? -1 : 1) * (k.desc ? -1 : 1);
        }
        return 0;
      });
    } else if ((m = /^head (\d+)$/.exec(command))) {
      rows = rows.slice(0, Number(m[1]));
    } else if ((m = /^fields (.+)$/.exec(command))) {
      columns = m[1].split(',').map((f) => f.trim().replace(/^`|`$/g, ''));
    } else {
      throw new Error(`fake PPL: cannot run the command ${command}`);
    }
  }
  rows = rows.slice(0, sizeLimit);
  const names = columns ?? [...new Set(rows.flatMap((r) => Object.keys(r)))];
  // Times as PPL timestamps; the schema says which columns are times.
  const timeColumns = new Set(['startTime', 'endTime', 'sdk_raw', 'first', 'first_start', 'latest']);
  return {
    schema: names.map((name) => ({ name, ...(timeColumns.has(name) ? { type: 'timestamp' } : {}) })),
    datarows: rows.map((r) => names.map((n) => r[n] ?? null)),
  };
}

/** A client transport for OpenSearchTraceRetriever({ client }) answering PPL over `docs`. */
export function fakePplClient(docs: Doc[], sizeLimit?: number, subMillisecond = false) {
  const queries: string[] = [];
  return {
    queries,
    client: {
      transport: {
        request: async (params: { body: { query: string } }) => {
          queries.push(params.body.query);
          return { body: runPpl(docs, params.body.query, sizeLimit, subMillisecond) };
        },
      },
    },
  };
}
