import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MASKED_SECRET } from "../../lib/schema/destinations";
import { SchemaForm } from "../../components/ConfigObjectEditor/SchemaForm";

// JITSU-284: in a saved row of a list that holds a mask, an optional object the row does not have shows no defaults for its
// fields (Ajv adds them only to an object that exists). Its required fields were still checked, with no value, and showed
// "Required" for what the server accepts; typing the field creates the object, and the row is then no longer the stored one.
// The fields of an absent object are not validated; once the object is there, they are.

const row = (settingsRequired: any, retries: any) => ({
  type: "object",
  properties: {
    token: { type: "string", airbyte_secret: true },
    settings: { type: "object", required: settingsRequired, properties: { retries } },
  },
});
const render = (schema: any, obj: any, path: string[]) =>
  renderToStaticMarkup(
    React.createElement(SchemaForm as any, { jsonSchema: schema, obj, path, showErrors: true, onChange: () => {} })
  );
const withDefault = { type: "integer", default: 3, title: "Retries" };
const noDefault = { type: "integer", title: "Retries" };

describe("the required fields of an object that a saved row does not have", () => {
  it("show no error", () => {
    const html = render(row(["retries"], withDefault), { token: MASKED_SECRET }, ["accounts", "0"]);
    expect(html).not.toContain("Required");
  });

  it("show no error when the field has no default either", () => {
    const html = render(row(["retries"], noDefault), { token: MASKED_SECRET }, ["accounts", "0"]);
    expect(html).not.toContain("Required");
  });

  it("are checked once the object is there", () => {
    const html = render(row(["retries"], noDefault), { token: MASKED_SECRET, settings: {} }, ["accounts", "0"]);
    expect(html).toContain("Required");
  });

  it("show the default of a field of an object that is there", () => {
    const html = render(row(["retries"], withDefault), { token: MASKED_SECRET, settings: {} }, ["accounts", "0"]);
    expect(html).not.toContain("Required");
  });
});
