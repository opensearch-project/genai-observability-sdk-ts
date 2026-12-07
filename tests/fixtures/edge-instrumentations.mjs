// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// Instrumentations that exercise register()'s edge cases. Shared state lives on globalThis so a
// test reads the same objects whatever module instance register() imported.
const state = (globalThis.__edgeInstrumentations ??= { instances: [], enableCalls: 0 });

/** Its constructor throws a value that is not an Error. */
export class CtorThrowsNonError {
  constructor() {
    throw 'cannot construct';
  }
}

/** Its constructor throws an Error, as one built for another OTel API version may. */
export class CtorThrowsError {
  constructor() {
    throw new Error('incompatible @opentelemetry/instrumentation');
  }
}

/** Its setTracerProvider() throws a value that is not an Error. */
export class ProviderThrowsNonError {
  setTracerProvider() {
    throw 'provider rejected';
  }
  enable() {}
}

/** Already enabled: register() must not call enable() again. */
export class AlreadyEnabled {
  setTracerProvider() {}
  isEnabled() {
    return true;
  }
  enable() {
    state.enableCalls += 1;
  }
}

/** A function another instrumentation already wrapped with shimmer. */
function foreignWrapped() {
  return 'foreign';
}
foreignWrapped.__wrapped = true;

/** Targets patched by WrapsTargets: two already wrapped by someone else, one plain. */
export const targets = {
  foreignA: { create: foreignWrapped },
  foreignB: { create: foreignWrapped },
  plain: { create: () => 'plain' },
};

/** A shimmer-style instrumentation with InstrumentationBase's _wrap / _unwrap. */
export class WrapsTargets {
  constructor() {
    state.instances.push(this);
  }
  _wrap(nodule, name, wrapper) {
    const original = nodule[name];
    const wrapped = wrapper(original);
    wrapped.__wrapped = true;
    wrapped.__original = original;
    nodule[name] = wrapped;
    return wrapped;
  }
  _unwrap(nodule, name) {
    nodule[name] = nodule[name].__original;
  }
  setTracerProvider() {}
  enable() {
    for (const nodule of [targets.foreignA, targets.foreignB, targets.plain]) {
      this._wrap(nodule, 'create', (original) => (...args) => `wrapped ${original(...args)}`);
    }
  }
  disable() {
    for (const nodule of [targets.foreignA, targets.plain]) this._unwrap(nodule, 'create');
  }
}
