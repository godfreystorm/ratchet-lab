// Runs untrusted bot source safely with node:vm.
//
// BOT SOURCE CONVENTION: a bot's `source` string must define a top-level
// function named `act` with the signature `function act(state, lib) { ... }`
// that returns `{ move, fire }`. It is NOT an ES module - no `export`, no
// `import`. This keeps compilation synchronous (required for a hard 10ms
// per-call timeout via vm.Script#runInContext) and keeps the LLM's job
// simple: "write a function called act". Example minimal bot:
//
//   function act(state, lib) {
//     if (state.enemy) return { move: 'stay', fire: lib.dirTo ? lib.dirTo(state) : 'N' };
//     return { move: 'N', fire: null };
//   }
//
// Helper functions may be declared alongside `act` in the same source string
// (they share the sandbox's global scope), but only `act` is called by the
// arena.

import vm from "node:vm";

export const ACT_TIMEOUT_MS = 10;
export const COMPILE_TIMEOUT_MS = 100;
export const MAX_STRIKES = 3;

/**
 * Compile bot source into a callable controller.
 *
 * @param {string} source - bot source defining `function act(state, lib) {...}`
 * @param {object} lib - named helper functions to inject as the second act() arg
 * @returns {{ act: (state) => {move, fire}, strikes: number, forfeited: boolean, crashLog: string[], libUsage: object }}
 */
export function createController(source, lib = {}) {
  const sandboxGlobal = {
    console: {
      log() {},
      warn() {},
      error() {},
    },
  };
  const context = vm.createContext(sandboxGlobal);

  const controller = {
    strikes: 0,
    forfeited: false,
    crashLog: [],
    libUsage: {},
    compileError: null,
  };

  // Wrap the library so we can count per-match calls without mutating the
  // shared library object (library.js owns cross-match/cross-generation totals).
  const wrappedLib = {};
  for (const [name, fn] of Object.entries(lib)) {
    controller.libUsage[name] = 0;
    wrappedLib[name] = (...args) => {
      controller.libUsage[name]++;
      return fn(...args);
    };
  }

  try {
    const compileScript = new vm.Script(source, { filename: "bot.js" });
    compileScript.runInContext(context, { timeout: COMPILE_TIMEOUT_MS });
    if (typeof context.act !== "function") {
      controller.compileError = "bot source did not define a function named `act`";
      controller.forfeited = true;
    }
  } catch (err) {
    controller.compileError = String(err && err.message ? err.message : err);
    controller.forfeited = true;
  }

  const callScript = controller.forfeited
    ? null
    : new vm.Script("__result = act(__state, __lib);", { filename: "bot-call.js" });

  controller.act = function act(state) {
    if (controller.forfeited) return { move: "stay", fire: null };
    context.__state = state;
    context.__lib = wrappedLib;
    context.__result = null;
    try {
      callScript.runInContext(context, { timeout: ACT_TIMEOUT_MS });
      const result = context.__result;
      if (!result || typeof result !== "object") {
        throw new Error("act() must return { move, fire }");
      }
      return result;
    } catch (err) {
      controller.strikes++;
      controller.crashLog.push(`tick ${state.tick}: ${String(err && err.message ? err.message : err)}`);
      if (controller.strikes >= MAX_STRIKES) {
        controller.forfeited = true;
      }
      return { move: "stay", fire: null };
    }
  };

  return controller;
}
