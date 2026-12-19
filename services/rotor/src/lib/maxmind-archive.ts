import { entries } from "tar";

export async function readMaxMindArchive(archive: Buffer): Promise<Buffer> {
  // tar detects gzip and skips unread entries without writing them to disk.
  for await (const entry of entries(archive, { strict: true })) {
    if (entry.type === "File" && entry.path.endsWith(".mmdb")) {
      return Buffer.from(await entry.arrayBuffer());
    }
  }
  throw new Error("MaxMind archive contains no .mmdb file");
}
