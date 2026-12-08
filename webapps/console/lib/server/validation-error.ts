import { z } from "zod";
import { ApiError } from "../shared/errors";

/**
 * One line for a failed field: where it is and what is wrong with it, never what was submitted. Zod's own message for
 * an unknown enum member quotes the value it received, and the field can hold a credential, so the line is built from
 * the issue's path and kind. The remaining default messages state a rule (a minimum length, a format) or are written by
 * us, and contain no input.
 */
export function describeIssue(issue: z.ZodIssue): string {
  const path = issue.path.join(".");
  const where = path || "value";
  switch (issue.code) {
    case "invalid_type":
      return issue.received === "undefined" ? `${where}: is required` : `${where}: expected ${issue.expected}`;
    case "invalid_enum_value":
      return `${where}: must be one of ${issue.options.join(", ")}`;
    case "invalid_literal":
      return `${where}: has an unexpected value`;
    case "unrecognized_keys":
      return `${path ? `${path}: ` : ""}unknown field(s) ${issue.keys.join(", ")}`;
    default:
      return `${where}: ${issue.message}`;
  }
}

/**
 * A caller's input that failed a schema the route could not state up front (a free-form record that a provider checks
 * later). The caller gets a 400 that names the fields, which is what a generic production 500 would take away.
 */
export function validationApiError(subject: string, error: z.ZodError, status = 400): ApiError {
  return new ApiError(`Invalid ${subject}: ${error.issues.map(describeIssue).join("; ")}`, {
    status,
    responseObject: {
      issues: error.issues.map(issue => ({ path: issue.path, code: issue.code, message: describeIssue(issue) })),
    },
  });
}
