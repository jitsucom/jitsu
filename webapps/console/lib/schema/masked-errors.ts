import { MASKED_SECRET } from "./destinations";

/** The part of an Ajv error the editor needs to tell which field, and which part of the schema, it is about */
export type FieldError = { instancePath?: string; schemaPath?: string; keyword?: string };

// JITSU-284: while a connector spec is missing, every credential value of a service reaches the editor as the mask, a
// string, even a number or a boolean (a port). When the spec arrives later, the editor checks those credentials against
// it, and the mask fails `type: integer` before the server had a chance to put the stored value back.
// A field that still holds the mask is not an input the user has to fix: it stands for the stored value.

function pointerParts(pointer: string): string[] {
  return pointer
    .split("/")
    .slice(1)
    .map(part => part.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function valueAtPointer(root: any, pointer: string): unknown {
  let node = root;
  for (const part of pointerParts(pointer)) {
    if (node === null || typeof node !== "object" || !Object.prototype.hasOwnProperty.call(node, part)) {
      return undefined;
    }
    node = node[part];
  }
  return node;
}

/** Whether `pointer` is `base` or inside it: `/rows/10` is not inside `/rows/1` */
function isWithin(pointer: string, base: string): boolean {
  return base === "" || pointer === base || pointer.startsWith(base + "/");
}

// The errors Ajv puts on the object of a choice for what a masked value stands for (the discriminator and the fields a
// mode requires). Any other keyword there is about what the user supplied: `additionalProperties` says an option does
// not take a field that was given.
const OWN_OBJECT_KEYWORDS = new Set(["required", "const", "enum", "oneOf", "anyOf"]);

// What a conditional (`if` / `then` / `else`) reports. Which branch applies depends on the values behind the mask, so
// for a masked choice the editor does not weigh it: it is left to the connection test and the connector. Working out
// whether a mask could decide a condition would mean re-implementing how a schema is evaluated (scoped references,
// `allOf`, `not`, ...), and each case it missed blocked a valid save.
// A schema path alternates keywords and names, and which is which depends on the keyword before: after a keyword that
// holds a map of schemas the next part is a name chosen by the connector (a field may be called `then`, `if` or even
// `properties`), after one that holds a list it is an index, after one that holds a single schema it is the next keyword.
// So the path is read from the start, and `if`, `then` and `else` count only where a keyword is expected.
const SCHEMA_MAPS = new Set([
  "properties",
  "patternProperties",
  "definitions",
  "$defs",
  "dependentSchemas",
  "dependencies",
]);
const SCHEMA_LISTS = new Set(["oneOf", "anyOf", "allOf", "prefixItems"]);
const SCHEMA_SINGLE = new Set([
  "items",
  "additionalProperties",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "propertyNames",
  "not",
]);
const isConditional = (error: FieldError): boolean => {
  if (error.keyword === "if") {
    return true;
  }
  const parts = (error.schemaPath ?? "").split("/");
  for (let i = 1; i < parts.length; ) {
    const keyword = parts[i];
    if (keyword === "if" || keyword === "then" || keyword === "else") {
      return true;
    }
    if (SCHEMA_MAPS.has(keyword) || SCHEMA_LISTS.has(keyword)) {
      i += 2; // the keyword and the name or index that follows it
    } else if (SCHEMA_SINGLE.has(keyword)) {
      i += 1;
    } else {
      return false; // a keyword that holds no schema (`minimum`, `required`, ...): nothing below it
    }
  }
  return false;
};

/** The node of the schema an Ajv `schemaPath` (`#/properties/a/oneOf`) points at, or undefined when it cannot be followed */
function schemaNodeAt(schema: any, schemaPath: string): unknown {
  if (!schemaPath.startsWith("#/")) {
    return undefined;
  }
  let node = schema;
  for (const part of pointerParts(schemaPath.slice(1))) {
    if (node === null || typeof node !== "object" || !Object.prototype.hasOwnProperty.call(node, part)) {
      return undefined;
    }
    node = node[part];
  }
  return node;
}

/** The keys that every option of a `oneOf` fixes to one value: the field that says which option a value is */
function discriminatorKeys(options: any[]): string[] {
  const counts = new Map<string, number>();
  for (const option of options) {
    for (const [key, property] of Object.entries<any>(option?.properties ?? {})) {
      if (property?.const !== undefined || property?.enum?.length === 1) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  return [...counts].filter(([, count]) => count === options.length).map(([key]) => key);
}

type ChoiceGroup = { instancePath: string; schemaPath: string; satisfied: boolean };

/**
 * The groups (a `oneOf` or `anyOf` and the object it was checked against) whose discriminator still holds the mask. No
 * option can match it, but it says nothing about the saved option either: the group stands for the saved values.
 * Ajv reports the errors of every option, so a value can fit the saved option and still fail another one (a port range
 * of each mode). The group is `satisfied` when some option has no error besides the masked values and the group's own
 * object: then none of its errors is the user's to fix. When no option fits, a typed field is wrong whatever the saved
 * option is.
 */
function maskedChoiceGroups(errors: FieldError[], credentials: any, schema: any): ChoiceGroup[] {
  if (schema === undefined) {
    return [];
  }
  const groups: ChoiceGroup[] = [];
  for (const error of errors) {
    if ((error.keyword !== "oneOf" && error.keyword !== "anyOf") || error.schemaPath === undefined) {
      continue;
    }
    const options = schemaNodeAt(schema, error.schemaPath);
    const instancePath = error.instancePath ?? "";
    const value: any = valueAtPointer(credentials, instancePath);
    if (
      !Array.isArray(options) ||
      value === null ||
      typeof value !== "object" ||
      !discriminatorKeys(options).some(
        key => Object.prototype.hasOwnProperty.call(value, key) && value[key] === MASKED_SECRET
      )
    ) {
      continue;
    }
    const schemaPath = error.schemaPath;
    const satisfied = options.some((_option, i) =>
      errors
        .filter(
          e => (e.schemaPath ?? "").startsWith(`${schemaPath}/${i}/`) && isWithin(e.instancePath ?? "", instancePath)
        )
        .every(e =>
          isConditional(e) || isMaskOnlyDuplicate(e, credentials)
            ? true
            : (e.instancePath ?? "") === instancePath
            ? OWN_OBJECT_KEYWORDS.has(e.keyword ?? "")
            : valueAtPointer(credentials, e.instancePath ?? "") === MASKED_SECRET
        )
    );
    groups.push({ instancePath, schemaPath, satisfied });
  }
  return groups;
}

/**
 * The errors that are not about a field holding the mask, nor about a choice (`oneOf`) whose discriminator holds it.
 * An error about the whole object is always kept. The compiled `schema` is needed only to find those choices.
 */
export function withoutMaskedFieldErrors<T extends FieldError>(
  errors: T[] | null | undefined,
  credentials: any,
  schema?: any
): T[] {
  const all = errors ?? [];
  const groups = maskedChoiceGroups(all, credentials, schema);
  return all.filter(error => {
    const pointer = error.instancePath ?? "";
    const schemaPath = error.schemaPath ?? "";
    // every choice the error belongs to: a choice nested in an option of another one is reported first by Ajv, and it can
    // be unsatisfied while the outer one is satisfied by another option (the visible values fit that one)
    const enclosing = groups.filter(
      g =>
        isWithin(pointer, g.instancePath) && (schemaPath === g.schemaPath || schemaPath.startsWith(`${g.schemaPath}/`))
    );
    // about a choice's own object ("no option matches", "option N misses a field"): nothing to fix. About a field deeper
    // in it: the user's to fix only when no option of any enclosing choice accepts the values
    if (
      enclosing.some(g => pointer === g.instancePath || g.satisfied) ||
      (enclosing.length > 0 && isConditional(error))
    ) {
      return false;
    }
    if (isMaskOnlyDuplicate(error, credentials)) {
      return false;
    }
    return pointer === "" || valueAtPointer(credentials, pointer) !== MASKED_SECRET;
  });
}

function hasMask(value: any): boolean {
  if (value === MASKED_SECRET) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some(hasMask);
  }
  return value !== null && typeof value === "object" && Object.values(value).some(hasMask);
}

/** The same text for equal JSON values, whatever the order of the keys: Ajv's deep equality, as a key for a set */
function canonical(value: any): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/**
 * Whether an error is a `uniqueItems` one that is only about masks. A list of secrets reaches the editor with every entry
 * replaced by the same mask, and Ajv reports those identical masks as duplicates at the path of the list, where the value
 * is an array and not a mask. Each mask stands for a different stored value, so an entry that holds a mask is not
 * compared: what is left is the user's to fix only when two of the entries typed or kept in plain view are equal.
 * A list with no mask is not looked at: Ajv has found a real duplicate, and rescanning a long list is wasted time in the
 * editor, which runs this on every Save and Test.
 */
function isMaskOnlyDuplicate(error: FieldError, credentials: any): boolean {
  if (error.keyword !== "uniqueItems") {
    return false;
  }
  const list = valueAtPointer(credentials, error.instancePath ?? "");
  if (!Array.isArray(list) || !hasMask(list)) {
    return false;
  }
  const seen = new Set<string>();
  for (const item of list) {
    if (hasMask(item)) {
      continue;
    }
    const key = canonical(item);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
  }
  return true;
}

/**
 * Runs a compiled validator on the value, or on a copy of it when it holds a mask. An Ajv that inserts schema defaults writes
 * them into what it checks, and a masked list that gains a key the stored rows do not have is no longer "untouched": the
 * server refuses to keep it. The form validates the live value while it renders, so it must not be the one written to.
 */
export function validateOnCopy(validate: (data: any) => boolean, value: any, inMaskedRow = false): boolean {
  // a value inside a saved row that holds a mask is checked as a copy too, even when it holds no mask itself: the defaults
  // Ajv adds would be written into the row ({@link inMaskedRow})
  return validate(inMaskedRow || hasMask(value) ? JSON.parse(JSON.stringify(value)) : value);
}

/**
 * Checks credentials with a compiled Ajv validator and returns the errors that are not about a masked field.
 * The editor's Ajv inserts schema defaults into what it checks, and that is what gets submitted. With masks in it, a
 * conditional schema reads the mask where the stored value was (`mode` masked, so `if mode is manual` is false) and
 * inserts the defaults of the wrong branch, which the server then keeps next to the restored value. So credentials that
 * hold a mask are checked as a copy and the submitted object is left alone.
 */
export function validateKeepingMasks(
  validate: { (data: any): boolean; errors?: (FieldError & { message?: string })[] | null; schema?: any },
  credentials: any
): (FieldError & { message?: string })[] {
  const target = hasMask(credentials) ? JSON.parse(JSON.stringify(credentials)) : credentials;
  return validate(target) ? [] : withoutMaskedFieldErrors(validate.errors, target, validate.schema);
}

/**
 * Whether the object is inside a saved row of a list that holds a mask: the row itself (a position in a list in `path`, and a
 * mask somewhere in it), or an object nested in such a row (`enclosing`, passed down by the form: a nested object that holds
 * no mask of its own cannot tell).
 */
export function isInMaskedRow(obj: any, path?: string[], enclosing = false): boolean {
  return enclosing || (path?.some(segment => /^\d+$/.test(String(segment))) === true && hasMask(obj));
}

/**
 * Whether the form leaves the default of a missing field out of an object it renders. A row of a list that holds a mask is a
 * saved row the server will restore and compare with the stored one: a key added to it, at any depth, makes it a different
 * row ("the list was changed"), so its defaults are left to the server and to the validation on a copy. `path` is the path of
 * the object, where a position in a list is a number; `enclosing` says that an object above it is such a row. An object
 * outside any list keeps getting its defaults, as the editor shows them.
 */
export function defaultDeferred(obj: any, name: string, field: any, path?: string[], enclosing = false): boolean {
  // a default of `0`, `false` or an empty text is a default too: Ajv applies it
  if (obj?.[name] !== undefined || field.default === undefined) {
    return false;
  }
  return isInMaskedRow(obj, path, enclosing);
}

/**
 * What the form writes into an object when it renders, for one field: a default for a missing value, or the constant of a
 * field that has one. A default that is left out of the object ({@link defaultDeferred}) is still what the field shows.
 */
export function initialValueFor(
  obj: any,
  name: string,
  field: any,
  path?: string[],
  enclosing = false
): { value: any } | undefined {
  const value = obj?.[name];
  if (value === undefined && field.default) {
    return defaultDeferred(obj, name, field, path, enclosing) ? undefined : { value: field.default };
  }
  if (field.const && value !== field.const) {
    return { value: field.const };
  }
  return undefined;
}

/** The value a field shows: the one in the object, or the default the form left out of it ({@link defaultDeferred}) */
export function shownValueFor(obj: any, name: string, field: any, path?: string[], enclosing = false): any {
  if (!defaultDeferred(obj, name, field, path, enclosing)) {
    return obj?.[name];
  }
  // an object the saved row does not have gets no defaults from Ajv for its fields: nothing is shown for them, and typing a
  // value creates the object. (An object that has a default of its own is shown with it, and so its fields with theirs)
  return obj === undefined || obj === null ? undefined : field.default;
}
