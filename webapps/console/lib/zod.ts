import { SafeParseReturnType, ZodError, ZodSchema } from "zod";

const isoRegex = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2}(?:\.\d*)?)((-(\d{2}):(\d{2})|Z)?)$/;

function tryParseISO8601(date: any): Date | undefined {
  if (typeof date !== "string" || !isoRegex.test(date)) {
    return undefined;
  }
  const d = new Date(date);
  if (isNaN(d.getTime())) {
    return undefined;
  }
  return d;
}

export function safeParseWithDate<T>(schema: ZodSchema<T>, input: any): SafeParseReturnType<any, T> {
  return schema.safeParse(
    transformObjectLeaves(input, (kev, val) => {
      const date = tryParseISO8601(val);
      return date ? date : val;
    })
  );
}

export function transformObjectLeaves(obj: any, proc: (key: keyof any, value: any) => any) {
  if (Array.isArray(obj)) {
    return obj.map(v => transformObjectLeaves(v, proc));
  }
  if (obj !== null && typeof obj === "object") {
    const newObj: any = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "object") {
        newObj[k] = transformObjectLeaves(v, proc);
      } else {
        newObj[k] = proc(k, v);
      }
    }
    return newObj;
  }
  return obj;
}

const undefinedMagicValue = "__*$undef$*__";

export function prepareZodObjectForSerialization(obj: any) {
  return transformObjectLeaves(obj, (key, val) => (val === undefined ? undefinedMagicValue : val));
}

export function prepareZodObjectForDeserialization(obj: any) {
  return transformObjectLeaves(obj, (key, val) => (val === undefinedMagicValue ? undefined : val));
}

export function createDisplayName(name: string) {
  return name
    .replace(/([A-Z])/g, " $1")
    .replace(/([-_][a-z]|^[a-z])/g, group => group.toUpperCase().replace("-", " ").replace("_", " "));
}

/**
 * The text with its control characters written out as \uXXXX: C0 and C1 controls (a line break, an escape sequence, a CSI
 * byte), DEL and the Unicode line and paragraph separators. A name the caller chose can end up in an issue path or message, and
 * the message is written to the text log, where a line break adds a line and an escape sequence reaches the terminal.
 */
export function escapeControlCharacters(text: string): string {
  return text.replace(
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

/**
 * The issues of a failed validation, in a form that is safe to return to the caller and to write to a log: where it failed
 * (path), what kind of failure (code) and a message. It never carries the value that was sent.
 *
 * ZodError itself is not that: the issues of an enum mismatch put the received value in the message and in a `received` field,
 * and a union keeps the issues of every branch. A request body can hold a password or a connector credential, and a field of a
 * secret type that is also an enum, literal or union is rare but possible, so the message of those codes is rebuilt from the
 * schema alone. A `custom` message is the one the schema author wrote, and is kept as it is. A message may hold a name the
 * caller chose (an unknown key), so control characters in it are written out, see above. The path is NOT rewritten: it is for a
 * program, and it has to name the exact key that failed (a key with a tab and a key with the text \u0009 are two keys). A
 * caller that writes a path to a log or a message escapes it there, see describeValidationIssues and the API wrapper.
 */
export function validationIssues(error: ZodError): {
  name: "ZodError";
  issues: { code: string; path: (string | number)[]; message: string }[];
} {
  return {
    name: "ZodError",
    issues: error.issues.map(issue => {
      let message = issue.message;
      if (issue.code === "invalid_enum_value") {
        message = `Invalid enum value. Expected ${issue.options
          .map(o => (typeof o === "string" ? `'${o}'` : String(o)))
          .join(" | ")}`;
      } else if (issue.code === "invalid_union") {
        message = "Invalid input";
      }
      return {
        code: issue.code,
        path: issue.path,
        message: escapeControlCharacters(message),
      };
    }),
  };
}

/** The issues of validationIssues() as one line of text, for an error message: "path: message; path: message". */
export function describeValidationIssues(error: ZodError): string {
  return validationIssues(error)
    .issues.map(issue => `${escapeControlCharacters(issue.path.join(".")) || "(root)"}: ${issue.message}`)
    .join("; ");
}
