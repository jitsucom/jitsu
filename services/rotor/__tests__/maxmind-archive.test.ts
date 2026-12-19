import { buffer } from "node:stream/consumers";
import { create, WriteEntry } from "tar";
import { describe, expect, it } from "vitest";
import { readMaxMindArchive } from "../src/lib/maxmind-archive";

describe("MaxMind archive reader", () => {
  it("reads the first regular database from a gzipped archive", async () => {
    const data = Buffer.from([0, 255, 1, 2]);
    const archive = await buffer(
      create({ gzip: true }, [
        new WriteEntry({ path: "GeoLite2/README.txt" }, "license"),
        new WriteEntry({ path: "alias.mmdb", type: "SymbolicLink", linkpath: "GeoLite2/README.txt" }),
        new WriteEntry({ path: "GeoLite2/City.mmdb" }, data),
        new WriteEntry({ path: "other.mmdb" }, "other"),
      ])
    );
    expect(await readMaxMindArchive(archive)).toEqual(data);
  });

  it("rejects archives without a database", async () => {
    const archive = await buffer(create({ gzip: true }, [new WriteEntry({ path: "LICENSE" }, "license")]));
    await expect(readMaxMindArchive(archive)).rejects.toThrow("no .mmdb file");
  });

  it("rejects invalid compressed data", async () => {
    await expect(readMaxMindArchive(Buffer.from([0x1f, 0x8b, 0, 0]))).rejects.toThrow();
  });
});
