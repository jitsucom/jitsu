import { describe, expect, it } from "vitest";
import { getConfigObjectType } from "../../lib/schema/config-objects";

describe("destination inputFilter: IAM external id", () => {
  const inputFilter = getConfigObjectType("destination").inputFilter;
  const run = (obj: any, op: "create" | "update" = "create") =>
    inputFilter({ id: "d1", type: "destination", workspaceId: "ws", name: "d", ...obj }, op, { id: "ws" } as any);

  it.each(["s3", "redshift"])("refuses the external id of another workspace for %s", async destinationType => {
    for (const op of ["create", "update"] as const) {
      await expect(
        run({ destinationType, authenticationMethod: "iam", externalID: "other" }, op)
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it("accepts the workspace's own external id and fills in a missing one", async () => {
    for (const externalID of ["ws", "", undefined]) {
      await expect(run({ destinationType: "s3", authenticationMethod: "iam", externalID })).resolves.toMatchObject({
        externalID: "ws",
      });
    }
  });

  it("leaves other authentication methods alone", async () => {
    const saved = await run({ destinationType: "s3", authenticationMethod: "accessKey", externalID: "other" });
    expect(saved).toMatchObject({ externalID: "other" });
  });
});

describe("Redshift TLS client key", () => {
  it("is masked if a stored destination has it", async () => {
    const stored: any = { id: "d1", type: "destination", workspaceId: "ws", name: "d", destinationType: "redshift" };
    const shown = await getConfigObjectType("destination").outputFilter({ ...stored, sslClientKey: "secret-key" });
    expect(JSON.stringify(shown)).not.toContain("secret-key");
  });
});
