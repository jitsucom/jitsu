import DiffContext from "../contexts/diff.js";
import PatchContext from "../contexts/patch.js";
import type { ArrayDelta, Delta, Filter, ObjectDelta } from "../types.js";

// '__proto__' must never be used as a property key — it bypasses normal
// property assignment and directly modifies the object's prototype chain.
// 'constructor' and 'prototype' are handled by the hasOwnProperty guards
// below (only own properties of the delta and of left are traversed, so an
// inherited 'constructor' is never followed into Object.prototype).
const UNSAFE_KEYS = new Set(["__proto__"]);

export const collectChildrenDiffFilter: Filter<DiffContext> = context => {
  if (!context || !context.children) {
    return;
  }
  const length = context.children.length;
  let child;
  let result = context.result as ObjectDelta | ArrayDelta;
  for (let index = 0; index < length; index++) {
    child = context.children[index];
    if (typeof child.result === "undefined") {
      continue;
    }
    // Patch ignores __proto__ and treats _t as an array marker. Replace the
    // containing object unless doing so could expose filtered sibling fields.
    if ((child.childName === "__proto__" || child.childName === "_t") && !context.options?.propertyFilter) {
      context.setResult([context.left, context.right]).exit();
      return;
    }
    if (child.childName === "__proto__") {
      continue;
    }
    result = result || {};
    (result as Record<string | number, Delta>)[child.childName!] = child.result;
  }
  if (result && context.leftIsArray) {
    result._t = "a";
  }
  context.setResult(result).exit();
};
collectChildrenDiffFilter.filterName = "collectChildren";

export const objectsDiffFilter: Filter<DiffContext> = context => {
  if (context.leftIsArray || context.leftType !== "object") {
    return;
  }

  const left = context.left as Record<string, unknown>;
  const right = context.right as Record<string, unknown>;

  let name;
  let child;
  const propertyFilter = context.options!.propertyFilter;
  for (name in left) {
    if (!Object.prototype.hasOwnProperty.call(left, name)) {
      continue;
    }
    if (propertyFilter && !propertyFilter(name, context)) {
      continue;
    }
    const rightValue = Object.prototype.propertyIsEnumerable.call(right, name) ? right[name] : undefined;
    child = new DiffContext(left[name], rightValue);
    context.push(child, name);
  }
  for (name in right) {
    if (!Object.prototype.hasOwnProperty.call(right, name)) {
      continue;
    }
    if (propertyFilter && !propertyFilter(name, context)) {
      continue;
    }
    if (!Object.prototype.propertyIsEnumerable.call(left, name)) {
      child = new DiffContext(undefined, right[name]);
      context.push(child, name);
    }
  }

  if (!context.children || context.children.length === 0) {
    context.setResult(undefined).exit();
    return;
  }
  context.exit();
};
objectsDiffFilter.filterName = "objects";

export const patchFilter: Filter<PatchContext> = function nestedPatchFilter(context) {
  if (!context.nested) {
    return;
  }
  const nestedDelta = context.delta as ObjectDelta | ArrayDelta;
  if (Object.prototype.hasOwnProperty.call(nestedDelta, "_t") && nestedDelta._t) {
    return;
  }
  const objectDelta = nestedDelta as ObjectDelta;
  const left = context.left;
  let name;
  let child;
  let childrenPushed = false;
  for (name in objectDelta) {
    if (UNSAFE_KEYS.has(name)) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(objectDelta, name)) {
      continue;
    }
    const leftValue =
      left !== null && typeof left === "object" && Object.prototype.hasOwnProperty.call(left, name)
        ? (left as Record<string, unknown>)[name]
        : undefined;
    child = new PatchContext(leftValue, objectDelta[name]);
    context.push(child, name);
    childrenPushed = true;
  }
  if (!childrenPushed) {
    context.setResult(context.left).exit();
    return;
  }
  context.exit();
};
patchFilter.filterName = "objects";

export const collectChildrenPatchFilter: Filter<PatchContext> = function collectChildrenPatchFilter(context) {
  if (!context || !context.children) {
    return;
  }
  const deltaWithChildren = context.delta as ObjectDelta | ArrayDelta;
  if (Object.prototype.hasOwnProperty.call(deltaWithChildren, "_t") && deltaWithChildren._t) {
    return;
  }
  // If left is not a real object we cannot patch it — return left as-is.
  if (context.left === null || typeof context.left !== "object") {
    context.setResult(context.left).exit();
    return;
  }
  const object = context.left as Record<string, unknown>;
  const length = context.children.length;
  let child;
  for (let index = 0; index < length; index++) {
    child = context.children[index];
    const property = child.childName as string;
    if (UNSAFE_KEYS.has(property)) {
      continue;
    }
    const own = Object.prototype.hasOwnProperty.call(object, property);
    if (child.result === undefined) {
      if (own) {
        delete object[property];
      }
    } else if (!own) {
      // Additions must shadow inherited setters and read-only defaults.
      Object.defineProperty(object, property, {
        value: child.result,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else if (object[property] !== child.result) {
      object[property] = child.result;
    }
  }
  context.setResult(object).exit();
};
collectChildrenPatchFilter.filterName = "collectChildren";
