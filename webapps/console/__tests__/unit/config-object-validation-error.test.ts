import { expect, it } from "vitest";
import { ApiError } from "../../lib/shared/errors";
import { parseObject } from "../../lib/schema/config-objects";

// A config object that fails its schema is answered with a validation error. On an update the object that is validated is the stored
// config merged with the submitted fields, so it holds the stored credentials, which a normal read masks. The answer and the log
// carry the diagnostics (which field, what is wrong) and not the object.
const STORED_SECRET = "stored-warehouse-password-123";

function validationError(type: string, object: any): ApiError {
  try {
    parseObject(type, object);
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("the object was expected to fail validation");
}

it.each(["destination", "stream", "function"])(
  "a %s that fails validation is not echoed back with its stored values",
  type => {
    // a field of the wrong type, next to a stored credential as the merge of an update would carry it
    const error = validationError(type, {
      id: 12345,
      type,
      credentials: { password: STORED_SECRET },
      password: STORED_SECRET,
    });
    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toContain("Failed to validate schema");
    const answer = JSON.stringify(error.responseObject);
    expect(answer).not.toContain(STORED_SECRET);
    expect(error.responseObject).not.toHaveProperty("object");
    // what remains is the diagnostic: the validation issues, so that the editor can show what to fix
    expect((error.responseObject as any).error?.issues?.length).toBeGreaterThan(0);
  }
);

// The second validation is the one of the destination type (the narrow schema): a destination that is valid in general and not for its
// type, which is what an update of a stored warehouse with a missing field looks like.
it.each(["clickhouse", "postgres", "bigquery", "webhook"])(
  "a %s destination that fails the schema of its own type is not echoed back with its stored values",
  destinationType => {
    const stored = {
      id: "d1",
      workspaceId: "w1",
      type: "destination",
      destinationType,
      name: "n",
      credentials: { password: STORED_SECRET },
    };
    const error = validationError("destination", stored);
    expect(error.message).toContain("Failed to validate schema");
    expect(JSON.stringify(error.responseObject)).not.toContain(STORED_SECRET);
    expect(error.responseObject).not.toHaveProperty("object");
    expect((error.responseObject as any).error?.issues?.length).toBeGreaterThan(0);
  }
);
