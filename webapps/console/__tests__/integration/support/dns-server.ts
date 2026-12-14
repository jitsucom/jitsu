import dgram from "node:dgram";

/**
 * A tiny authoritative DNS server for tests: answers TXT queries over UDP from a table, NXDOMAIN for unknown hosts, SERVFAIL for
 * hosts marked as failing. It lets the real resolver code (node's c-ares) run the whole lookup instead of a stub.
 */
export type DnsRecords = Map<string, string[][]>; // host -> records, each record is the list of its strings

export async function startDnsServer() {
  const records: DnsRecords = new Map();
  const failing = new Set<string>();
  const queries: string[] = [];
  const socket = dgram.createSocket("udp4");

  socket.on("message", (msg, rinfo) => {
    const labels: string[] = [];
    let offset = 12;
    while (msg[offset] !== 0) {
      const len = msg[offset];
      labels.push(msg.subarray(offset + 1, offset + 1 + len).toString("ascii"));
      offset += len + 1;
    }
    offset += 1; // the terminating zero
    const qtype = msg.readUInt16BE(offset);
    const questionEnd = offset + 4;
    const host = labels.join(".").toLowerCase();
    queries.push(host);

    const answers = qtype === 16 ? records.get(host) ?? [] : [];
    const rcode = failing.has(host) ? 2 : records.has(host) || qtype !== 16 ? 0 : 3;
    const body: Buffer[] = [];
    for (const record of rcode === 0 ? answers : []) {
      const rdata = Buffer.concat(
        record.map(s => {
          const b = Buffer.from(s, "utf8");
          return Buffer.concat([Buffer.from([b.length]), b]);
        })
      );
      const head = Buffer.alloc(12);
      head.writeUInt16BE(0xc00c, 0); // pointer to the question name
      head.writeUInt16BE(16, 2); // TXT
      head.writeUInt16BE(1, 4); // IN
      head.writeUInt32BE(0, 6); // TTL
      head.writeUInt16BE(rdata.length, 10);
      body.push(head, rdata);
    }
    const header = Buffer.alloc(12);
    header.writeUInt16BE(msg.readUInt16BE(0), 0);
    header.writeUInt16BE(0x8180 | rcode, 2); // response, recursion desired and available
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(rcode === 0 ? answers.length : 0, 6);
    socket.send(Buffer.concat([header, msg.subarray(12, questionEnd), ...body]), rinfo.port, rinfo.address);
  });

  await new Promise<void>(resolve => socket.bind(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  return {
    address: `127.0.0.1:${port}`,
    records,
    failing,
    queries,
    close: () => new Promise<void>(resolve => socket.close(() => resolve())),
  };
}
