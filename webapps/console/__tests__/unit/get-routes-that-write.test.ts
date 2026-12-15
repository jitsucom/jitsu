import fs from "fs";
import path from "path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// JITSU-302: a cross-site GET is refused only for a route that opts in (`mutates` or `rejectCrossSite`, see lib/server/cross-site.ts).
// The opt-in is easy to forget, and nothing noticed when it was: `user/cli-key` stored a CLI key on every GET with no flag.
//
// This reads the source of every route under pages/api and fails for a GET spec whose handler writes to the database (a Prisma
// create, update, upsert or delete, a raw execute, or a raw query whose SQL writes) without either flag. It cannot see a write hidden inside a helper function,
// and it does not see the raw `export default handler` files that never run the API wrapper. It is a net for the common case,
// not a proof.
//
// SQL is read as text. In a tagged template (`$queryRaw`, `$executeRaw`, `Prisma.sql`) only the literal parts count, because a `${...}`
// is a bound value. A raw query given as a call argument is read when it is a string, a template without a `${...}` (Prisma inserts
// that as text) or a `Prisma.sql` fragment; anything else cannot be told from a write, so it is flagged. That is where the scanner stops: it does not follow
// variables or helpers, and it is not meant to grow into a SQL parser.
//
// A GET that writes only incidentally to its own read (a row created on a user's first visit) is
// listed in INCIDENTAL_WRITES below, with the reason. An entry that stops being needed fails the test too, so the list cannot rot.

const WRITE_CALL =
  /\.(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)$/;
// `$executeRaw` runs a statement for its effect. `$queryRaw` returns rows, which is a read unless the SQL itself writes.
const EXECUTE_RAW = /\.\$executeRaw(Unsafe)?$/;
const QUERY_RAW = /\.\$queryRaw(Unsafe)?$/;
// `Prisma.sql`...`` builds a fragment that is passed to a raw query
const SQL_FRAGMENT = /(^|\.)sql$/;
const PRISMA_RAW = /(^|\.)Prisma\.raw$/;
const WRITING_SQL = /\b(insert|update|delete|merge|truncate|alter|create|drop)\b/i;

/**
 * True when the SQL writes. A keyword inside a string literal or a quoted identifier is text (`SELECT 'update'`, `SELECT "update"` and SELECT `update` are reads), so
 * those are blanked first. They are read as tokens, left to right, in one pass: a single-quoted literal, a double-quoted identifier, a backtick-quoted identifier or
 * a dollar-quoted string ($tag$ ... $tag$, a tag being any identifier, a non-ASCII letter included, and not directly after an identifier character: col$a$ is one
 * identifier) takes its quotes with it, so a quote or a $ inside one token cannot
 * pair with a quote of another and hide the statement between them: the apostrophe of a "team's rows", the backtick in a string, the $ of a JSONPath.
 *
 * Nothing is blanked where the pairing cannot be trusted, and the keywords are judged as they stand: a backslash (an E'' string) or a comment (which can hold a quote)
 * anywhere in the text; and a quote or a $ that is not a parameter marker ($1) left over after the pairing, which means something did not pair as expected.
 */
function writingSql(sql: string): boolean {
  if (/\\|--|\/\*/.test(sql)) {
    return WRITING_SQL.test(sql);
  }
  const blanked = sql.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|(?<![\p{L}\p{N}_$])\$((?:[\p{L}_][\p{L}\p{N}_]*)?)\$[\s\S]*?\$\1\$/gu,
    quoted => (quoted[0] === "$" ? "''" : quoted[0] + quoted[0])
  );
  const leftOver = /['"`]|\$(?!\d)/.test(blanked.replace(/''|""|``/g, ""));
  return WRITING_SQL.test(leftOver ? sql : blanked);
}

export type GetSpec = { style: "Api" | "createRoute"; flagged: boolean; writes: string[] };

function flaggedBy(spec: ts.ObjectLiteralExpression): boolean {
  return spec.properties.some(
    prop =>
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      (prop.name.text === "mutates" || prop.name.text === "rejectCrossSite") &&
      prop.initializer.kind === ts.SyntaxKind.TrueKeyword
  );
}

/** The literal text of a template, without its `${...}` parts. */
function literalTextOf(template: ts.TemplateLiteral): string {
  return ts.isNoSubstitutionTemplateLiteral(template)
    ? template.text
    : template.head.text + template.templateSpans.map(span => ` ${span.literal.text}`).join("");
}

/**
 * The SQL of a raw query given as a call argument, or undefined when the scanner cannot read it: a variable, a concatenation, a
 * call, or a plain template with a `${...}` in it (which Prisma inserts as text, so it can be any statement). A string, a template
 * without a substitution and a `Prisma.sql` fragment are read.
 */
function sqlTextOf(node: ts.Node | undefined, sf: ts.SourceFile): string | undefined {
  if (node === undefined) {
    return undefined;
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTaggedTemplateExpression(node) && SQL_FRAGMENT.test(node.tag.getText(sf))) {
    // a fragment binds its `${...}` as values
    return literalTextOf(node.template);
  }
  return undefined;
}

function writesIn(node: ts.Node, sf: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (n: ts.Node) => {
    // Prisma's raw SQL is written both as a call, `$executeRawUnsafe("...")`, and as a tagged template, $executeRaw`...`.
    // In a tagged template the `${...}` parts are bound values, not SQL.
    const tagged = ts.isTaggedTemplateExpression(n);
    const call = ts.isCallExpression(n);
    if (tagged || call) {
      const callee = (tagged ? n.tag : n.expression).getText(sf).replace(/\s+/g, "");
      const sql = tagged ? literalTextOf(n.template) : sqlTextOf(n.arguments[0], sf);
      const writes =
        (call && WRITE_CALL.test(callee)) ||
        EXECUTE_RAW.test(callee) ||
        // a raw query is a read unless its SQL writes; SQL that cannot be read cannot be told from a write
        (QUERY_RAW.test(callee) && (sql === undefined || writingSql(sql))) ||
        // a composed fragment, passed to a raw query: judged on its own text
        (tagged && SQL_FRAGMENT.test(callee) && writingSql(sql ?? "")) ||
        // Prisma.raw(...) inserts its argument as SQL; judged only when the argument is a literal, since it is a piece of a query
        // whose own text is read (an ORDER BY direction passed as a variable is common and harmless)
        (call && PRISMA_RAW.test(callee) && writingSql(sqlTextOf(n.arguments[0], sf) ?? ""));
      if (writes) {
        found.push(callee.slice(-60));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

/** The GET specs of a route file, in both ways routes are written: `{ GET: { ..., handle } }` and `createRoute().GET({...}).handler(fn)`. */
export function getSpecsOf(source: string, fileName: string): GetSpec[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const specs: GetSpec[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAssignment(n) && n.name.getText(sf) === "GET" && ts.isObjectLiteralExpression(n.initializer)) {
      const handle = n.initializer.properties.find(p => p.name && p.name.getText(sf) === "handle");
      specs.push({
        style: "Api",
        flagged: flaggedBy(n.initializer),
        writes: handle ? writesIn(handle, sf) : [],
      });
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "handler") {
      const inner = n.expression.expression;
      if (
        ts.isCallExpression(inner) &&
        ts.isPropertyAccessExpression(inner.expression) &&
        inner.expression.name.text === "GET"
      ) {
        const arg = inner.arguments[0];
        specs.push({
          style: "createRoute",
          flagged: !!arg && ts.isObjectLiteralExpression(arg) && flaggedBy(arg),
          writes: n.arguments[0] ? writesIn(n.arguments[0], sf) : [],
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return specs;
}

const violationsOf = (specs: GetSpec[]) => specs.filter(s => !s.flagged && s.writes.length > 0);

// Paths are relative to webapps/console. Each entry says why the write is part of reading, not an action of its own.
const INCIDENTAL_WRITES: Record<string, string> = {};

const consoleDir = path.resolve(__dirname, "../..");
const apiDir = path.join(consoleDir, "pages/api");

function routeFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

describe("the analysis of a route file", () => {
  it("reports a GET that writes without a flag, in both ways routes are written (the shape `user/cli-key` had)", () => {
    const apiStyle = `const api = { GET: { auth: true, handle: async ({ user }) => { await db.prisma().userApiToken.create({ data: {} }); } } };`;
    const builderStyle = `export default createRoute().GET({ auth: true }).handler(async () => { await db.prisma().thing.upsert({}); }).toNextApiHandler();`;
    expect(violationsOf(getSpecsOf(apiStyle, "a.ts")).map(s => s.style)).toEqual(["Api"]);
    expect(violationsOf(getSpecsOf(builderStyle, "b.ts")).map(s => s.style)).toEqual(["createRoute"]);
  });

  // Prisma's bulk writes that return rows are writes too, and the console already uses one (review of 15 Dec 2026)
  it("reports the bulk writes that return rows", () => {
    for (const method of ["updateManyAndReturn", "createManyAndReturn"]) {
      const src = `export default createRoute().GET({ auth: true }).handler(async () => { await db.prisma().thing.${method}({}); }).toNextApiHandler();`;
      expect(violationsOf(getSpecsOf(src, "d.ts")), method).toHaveLength(1);
    }
  });

  // A keyword inside a SQL string literal is text, not a command: `SELECT 'update'` is a read. The scanner pairs quotes only when that cannot go wrong; where
  // it could (a backslash or an E'' string, dollar quoting, a comment, which can hold an apostrophe), it reads nothing as a literal and flags as before.
  it("reads a keyword inside a SQL string literal as text, and still reports a write beside it", () => {
    const route = (body: string) =>
      `export default createRoute().GET({ auth: true }).handler(async () => { ${body} }).toNextApiHandler();`;
    const reads = [
      `await db.prisma().$queryRawUnsafe("SELECT 'update' AS event_type");`,
      `await db.prisma().$queryRawUnsafe("SELECT 'it''s a delete' AS t");`,
      "await db.prisma().$queryRaw`select 'drop' as a`;",
    ];
    for (const body of reads) {
      expect(violationsOf(getSpecsOf(route(body), "e.ts")), body).toHaveLength(0);
    }
    const writes = [
      `await db.prisma().$queryRawUnsafe("SELECT 'a'; delete from t");`,
      `await db.prisma().$queryRawUnsafe("SELECT 'a' AS x; update t set a = 'b'");`,
      String.raw`await db.prisma().$queryRawUnsafe("select E'\\'' ; delete from t; --'");`,
      `await db.prisma().$queryRawUnsafe("select $$x$$; delete from t");`,
      String.raw`await db.prisma().$queryRawUnsafe("select 1 -- it's here\n; select 'x'; delete from t -- end's");`,
      `await db.prisma().$queryRawUnsafe("select 'unterminated update");`,
    ];
    for (const body of writes) {
      expect(violationsOf(getSpecsOf(route(body), "f.ts")), body).toHaveLength(1);
    }
  });

  // Quotes pair in the order the text has them, and a double-quoted identifier can hold an apostrophe: a CTE named "team's rows" used twice made the apostrophes
  // of the two names pair across the statement and blank the UPDATE between them (review of 15 Dec 2026). The SQL is built with JSON.stringify so the quotes in it
  // reach the scanner exactly as written here.
  it("pairs quotes in order, so a quoted identifier cannot hide the statement between two of its uses", () => {
    const sqlRoute = (sql: string) =>
      `export default createRoute().GET({ auth: true }).handler(async () => { await db.prisma().$queryRawUnsafe(${JSON.stringify(
        sql
      )}); }).toNextApiHandler();`;
    const writes = [
      `WITH "team's rows" AS (SELECT id FROM t) UPDATE items SET a = 1 WHERE team_id IN (SELECT id FROM "team's rows")`,
      `SELECT "a'b" FROM t; delete from t; SELECT "c'd" FROM t`,
      `select 'x'; update "t" set "a" = 1`,
      `select "abc; delete from t`,
      `select 'it''s' AS x, "a'b" FROM t; drop table t`,
      // a backtick-quoted identifier (MySQL) can hold an apostrophe too: it is a token of its own, so the apostrophes of two of them cannot pair across the write
      "SELECT `a'b` FROM t; delete from t; SELECT `c'd` FROM t",
      // a dollar-quote tag is any identifier, a non-ASCII letter included: the double quotes of the two dollar-quoted values must not pair across the UPDATE
      `SELECT $é$"$é$; UPDATE t SET a = 1 WHERE b = $é$"$é$`,
      // a quote left over after the pairing means it did not go as expected
      `select 'a'' ; delete from t`,
      // a dollar quote that directly follows an identifier character is not an opener: col$a$ is one identifier, and what follows it is not inside a string
      "SELECT col$a$ FROM t; DELETE FROM t; SELECT $a$ x $a$",
      "SELECT é$a$ FROM t; DELETE FROM t; SELECT $a$ x $a$",
      // two of them: nothing is left over for the net to see, so only the rule about identifiers keeps the DELETE in view
      "SELECT col$a$ FROM t; DELETE FROM t; SELECT 1 AS y$a$",
    ];
    for (const sql of writes) {
      expect(violationsOf(getSpecsOf(sqlRoute(sql), "g.ts")), sql).toHaveLength(1);
    }
    const reads = [
      `SELECT "update" FROM t`,
      `SELECT 'say "hi' AS x, "drop" FROM t`,
      `SELECT "it's" FROM t WHERE a = 'update'`,
      `SELECT "a""b" FROM "delete" WHERE c = 'x''y'`,
      // a backtick is ordinary text inside a PostgreSQL string, and an identifier of its own outside one
      "SELECT 'use `update` to change it' AS help",
      "SELECT `update` FROM t",
      // a $ inside a literal is text (a JSONPath), and a dollar-quoted string is a token like the other three, whatever its tag
      `SELECT jsonb_path_exists('{"update":1}'::jsonb, '$.update')`,
      "SELECT $$update$$ AS word",
      `SELECT $tag$say "hi" and 'update'$tag$ AS t`,
      "SELECT $é$update$é$ AS word",
      `SELECT * FROM t WHERE id = $1 AND name = 'update'`,
      // the text between a tag and the same tag is the string, a semicolon and a keyword included
      "SELECT $a$ x $b$; delete from t; $a$ AS text",
    ];
    for (const sql of reads) {
      expect(violationsOf(getSpecsOf(sqlRoute(sql), "h.ts")), sql).toHaveLength(0);
    }
  });

  it("reports a raw write too", () => {
    const src = `export default createRoute().GET({ auth: true }).handler(async () => { await db.prisma().$executeRawUnsafe("delete from t"); }).toNextApiHandler();`;
    expect(violationsOf(getSpecsOf(src, "c.ts"))).toHaveLength(1);
  });

  // Prisma's tagged-template form (`$executeRaw`...``) is a tagged template expression, not a call; the console uses it
  it("reports a raw write written as a tagged template, and tells a read from a write for $queryRaw", () => {
    const builder = (body: string) =>
      `export default createRoute().GET({ auth: true }).handler(async () => { ${body} }).toNextApiHandler();`;
    const executeTagged = builder("await db.prisma().$executeRaw`update t set a = 1 where id = ${id}`;");
    const queryWrite = builder("return db.prisma().$queryRaw`insert into t (a) values (${a}) returning id`;");
    const queryRead = builder('return db.prisma().$queryRaw`select max("updatedAt") from t where id = ${id}`;');
    const queryReadCall = builder('return db.prisma().$queryRawUnsafe("select 1");');
    expect(violationsOf(getSpecsOf(executeTagged, "i.ts"))).toHaveLength(1);
    expect(violationsOf(getSpecsOf(queryWrite, "j.ts"))).toHaveLength(1);
    expect(violationsOf(getSpecsOf(queryRead, "k.ts"))).toHaveLength(0);
    expect(violationsOf(getSpecsOf(queryReadCall, "l.ts"))).toHaveLength(0);
  });

  // The scanner reads SQL as text. It reads only the literal text of a template (a `${...}` is a bound value, not SQL), and a raw
  // query whose SQL it cannot read is flagged, because it cannot be told from a write.
  it("flags a raw query whose SQL is not a readable literal (a variable, a concatenation)", () => {
    const builder = (body: string) =>
      `export default createRoute().GET({ auth: true }).handler(async () => { ${body} }).toNextApiHandler();`;
    const variable = builder('const sql = "UPDATE t SET a = 1 RETURNING id"; return db.prisma().$queryRawUnsafe(sql);');
    const concatenated = builder('return db.prisma().$queryRawUnsafe("update t set a = " + a);');
    const literal = builder('return db.prisma().$queryRawUnsafe("select 1");');
    expect(violationsOf(getSpecsOf(variable, "m.ts"))).toHaveLength(1);
    expect(violationsOf(getSpecsOf(concatenated, "n.ts"))).toHaveLength(1);
    expect(violationsOf(getSpecsOf(literal, "o.ts"))).toHaveLength(0);
  });

  it("does not read a bound value as SQL, but does read a composed Prisma.sql fragment", () => {
    const builder = (body: string) =>
      `export default createRoute().GET({ auth: true }).handler(async () => { ${body} }).toNextApiHandler();`;
    const bound = builder('return db.prisma().$queryRaw`select id from sample where status = ${"update"}`;');
    const boundVar = builder(
      "return db.prisma().$queryRaw`select id from sample where status = ${status} and k = ${delete_}`;"
    );
    const writeFragment = builder("return db.prisma().$queryRaw`${Prisma.sql`delete from t where id = ${id}`}`;");
    const readFragment = builder("return db.prisma().$queryRaw`${Prisma.sql`select id from t where id = ${id}`}`;");
    expect(violationsOf(getSpecsOf(bound, "p.ts"))).toHaveLength(0);
    expect(violationsOf(getSpecsOf(boundVar, "q.ts"))).toHaveLength(0);
    expect(violationsOf(getSpecsOf(writeFragment, "r.ts"))).toHaveLength(1);
    expect(violationsOf(getSpecsOf(readFragment, "s.ts"))).toHaveLength(0);
  });

  // `${...}` is a bound value in a tagged `$queryRaw`/`$executeRaw`, but text inserted into the SQL in a plain template passed to
  // `$queryRawUnsafe` and in `Prisma.raw(...)`
  it("reads interpolation as SQL where Prisma inserts it as text, and as a value where it binds it", () => {
    const builder = (body: string) =>
      `export default createRoute().GET({ auth: true }).handler(async () => { ${body} }).toNextApiHandler();`;
    const plainTemplate = builder("return db.prisma().$queryRawUnsafe(`${statement} where id = 1`);");
    const rawFragment = builder('return db.prisma().$queryRaw`${Prisma.raw("delete from t")}`;');
    const rawDirection = builder(
      "return db.prisma().$queryRaw`select id from t order by id ${Prisma.raw(direction)}`;"
    );
    const literalTemplate = builder("return db.prisma().$queryRawUnsafe(`select 1`);");
    expect(violationsOf(getSpecsOf(plainTemplate, "t.ts"))).toHaveLength(1);
    expect(violationsOf(getSpecsOf(rawFragment, "u.ts"))).toHaveLength(1);
    // a raw fragment that is not a literal is not judged: it is a piece of a query whose own text is read
    expect(violationsOf(getSpecsOf(rawDirection, "v.ts"))).toHaveLength(0);
    expect(violationsOf(getSpecsOf(literalTemplate, "w.ts"))).toHaveLength(0);
  });

  it("reads a Prisma.sql fragment passed straight to a raw query", () => {
    const builder = (body: string) =>
      `export default createRoute().GET({ auth: true }).handler(async () => { ${body} }).toNextApiHandler();`;
    const readFragment = builder("return db.prisma().$queryRaw(Prisma.sql`select 1 where id = ${id}`);");
    const writeFragment = builder("return db.prisma().$queryRaw(Prisma.sql`update t set a = ${a} returning id`);");
    expect(violationsOf(getSpecsOf(readFragment, "x.ts"))).toHaveLength(0);
    expect(violationsOf(getSpecsOf(writeFragment, "y.ts"))).toHaveLength(1);
  });

  it("accepts a GET that carries either flag, and one that only reads", () => {
    const flagged = `const api = { GET: { auth: true, mutates: true, handle: async () => { await db.prisma().t.create({}); } } };`;
    const rejecting = `export default createRoute().GET({ auth: true, rejectCrossSite: true }).handler(async () => { await db.prisma().t.update({}); });`;
    const reads = `export default createRoute().GET({ auth: true }).handler(async () => db.prisma().t.findMany({}));`;
    expect(violationsOf(getSpecsOf(flagged, "d.ts"))).toHaveLength(0);
    expect(violationsOf(getSpecsOf(rejecting, "e.ts"))).toHaveLength(0);
    expect(violationsOf(getSpecsOf(reads, "f.ts"))).toHaveLength(0);
  });

  it("does not count a flag set to false, or a write in a POST of the same file", () => {
    const off = `const api = { GET: { auth: true, mutates: false, handle: async () => { await db.prisma().t.create({}); } } };`;
    const post = `const api = { GET: { auth: true, handle: async () => 1 }, POST: { auth: true, handle: async () => { await db.prisma().t.create({}); } } };`;
    expect(violationsOf(getSpecsOf(off, "g.ts"))).toHaveLength(1);
    expect(violationsOf(getSpecsOf(post, "h.ts"))).toHaveLength(0);
  });
});

describe("the GET routes under pages/api", () => {
  const found = routeFiles(apiDir).map(file => ({
    rel: path.relative(consoleDir, file).split(path.sep).join("/"),
    specs: getSpecsOf(fs.readFileSync(file, "utf8"), file),
  }));

  it("are actually being read, in both ways routes are written", () => {
    const specs = found.flatMap(f => f.specs);
    // a walker that silently matches nothing would pass every check below
    expect(specs.length).toBeGreaterThan(50);
    expect(specs.some(s => s.style === "Api")).toBe(true);
    expect(specs.some(s => s.style === "createRoute")).toBe(true);
    expect(specs.some(s => s.flagged)).toBe(true);
  });

  it("do not write to the database without `mutates` or `rejectCrossSite`, except the listed incidental writes", () => {
    const offenders = found
      .filter(f => violationsOf(f.specs).length > 0 && !(f.rel in INCIDENTAL_WRITES))
      .map(f => f.rel);
    expect(
      offenders,
      "a GET that writes must set `mutates: true` (blocked in maintenance) or `rejectCrossSite: true` (kept available); " +
        "if the write is only part of reading, list the route in INCIDENTAL_WRITES with the reason"
    ).toEqual([]);
  });

  it("have no stale entry in the list of incidental writes", () => {
    const stale = Object.keys(INCIDENTAL_WRITES).filter(rel => {
      const f = found.find(x => x.rel === rel);
      return !f || violationsOf(f.specs).length === 0;
    });
    expect(stale, "these routes no longer have an unflagged GET that writes: remove them from the list").toEqual([]);
  });
});
