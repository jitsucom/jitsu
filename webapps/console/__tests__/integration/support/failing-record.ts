// A client whose write of the record that a claim has been served fails, on the connection itself and inside a transaction taken from it. Everything else
// goes to the real client. Used to check that a claim and its record are committed together: a claim that is served without the record is what lets the next
// revoke switch enforcement off.
const failingRecord = (real: any) => ({
  findFirst: (...args: any[]) => real.findFirst(...args),
  create: async () => {
    throw new Error("the record could not be written");
  },
});

export function withFailingRecord(client: any): any {
  return new Proxy(client, {
    get(target, key) {
      if (key === "globalProps") return failingRecord(target.globalProps);
      if (key === "$transaction") {
        return (fn: any, ...rest: any[]) => target.$transaction((tx: any) => fn(withFailingRecord(tx)), ...rest);
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
