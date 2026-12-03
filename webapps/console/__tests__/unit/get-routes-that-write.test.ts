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
// A GET that writes only incidentally to its own read (a row created on a user's first visit) is
// listed in INCIDENTAL_WRITES below, with the reason. An entry that stops being needed fails the test too, so the list cannot rot.

const WRITE_CALL = /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)$/;
// `$executeRaw` runs a statement for its effect. `$queryRaw` returns rows, which is a read unless the SQL itself writes.
const EXECUTE_RAW = /\.\$executeRaw(Unsafe)?$/;
const QUERY_RAW = /\.\$queryRaw(Unsafe)?$/;
const WRITING_SQL = /\b(insert|update|delete|merge|truncate|alter|create|drop)\b/i;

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

function writesIn(node: ts.Node, sf: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (n: ts.Node) => {
    // Prisma's raw SQL is written both as a call, `$executeRawUnsafe("...")`, and as a tagged template, $executeRaw`...`
    const sql = ts.isTaggedTemplateExpression(n) ? n.template : ts.isCallExpression(n) ? n.arguments[0] : undefined;
    const callee = ts.isTaggedTemplateExpression(n)
      ? n.tag.getText(sf).replace(/\s+/g, "")
      : ts.isCallExpression(n)
      ? n.expression.getText(sf).replace(/\s+/g, "")
      : undefined;
    if (callee !== undefined) {
      if (
        (ts.isCallExpression(n) && WRITE_CALL.test(callee)) ||
        EXECUTE_RAW.test(callee) ||
        (QUERY_RAW.test(callee) && sql !== undefined && WRITING_SQL.test(sql.getText(sf)))
      ) {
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
const INCIDENTAL_WRITES: Record<string, string> = {
  "pages/api/init-user.ts":
    "creates the user's profile row on their first visit; repeating it does nothing, and the response is the caller's own data",
};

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
