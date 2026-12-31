"use strict";

const test = require("node:test");
const incarnationFixture = require("./test/incarnation-fixture.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const runtimeHost = require("./app-runtime.js");

const moduleFiles = [
  "app-state.js", "app-storage.js", "app-actions.js", "app-sync.js",
  "app-bootstrap.js", "app-session.js", "app-view.js"
];
const browserModules = moduleFiles.map((file) => require(`./${file}`));

function source(file) {
  return fs.readFileSync(path.join(__dirname, file), "utf8");
}

test("browser responsibility modules form one validated dependency graph", () => {
  const externals = {
    host: { document: {} }, elements: {},
    syncCore: { compareTimerCommands: () => 0 }, syncStorage: {},
    sharedCoreHost: {}, translations: {}
  };
  const builder = runtimeHost.createRuntime({ state: {}, externals });
  builder.install({ manifest: { name: "startup", provides: ["resumeStartup"] },
    create: () => ({ resumeStartup: async () => true }) });
  for (const browserModule of browserModules) builder.install(browserModule);
  const graph = builder.finalize().describe();
  assert.deepEqual(graph.map(({ name }) => name), [
    "startup", "state", "storage", "actions", "sync", "bootstrap", "session", "view"
  ]);
  const providers = new Map();
  for (const manifest of graph) {
    for (const action of manifest.provides) providers.set(action, manifest.name);
  }
  for (const manifest of graph) {
    for (const dependency of manifest.requires) {
      assert.ok(providers.has(dependency), `${manifest.name} requires missing ${dependency}`);
      assert.notEqual(providers.get(dependency), manifest.name, `${manifest.name} declares itself as dependency`);
    }
  }
});

test("browser runtime validates revision events at module boundaries", () => {
  const revisions = [];
  const listener = {
    manifest: {
      name: "listener", externals: [], requires: [], provides: ["revisions"],
      emits: [], listens: ["revision-hint"]
    },
    create({ listen }) {
      listen("revision-hint", (event) => revisions.push(event.revision));
      return { revisions: () => revisions };
    }
  };
  const emitter = {
    manifest: {
      name: "emitter", externals: [], requires: [], provides: ["sendRevision"],
      emits: ["revision-hint"], listens: []
    },
    create({ emit }) {
      return { sendRevision: (revision) => emit("revision-hint", { revision }) };
    }
  };
  const builder = runtimeHost.createRuntime({ state: {}, externals: {} });
  builder.install(listener);
  builder.install(emitter);
  const runtime = builder.finalize();
  runtime.call("sendRevision", 7);
  runtime.call("sendRevision", null);
  assert.deepEqual(revisions, [7, null]);
  assert.throws(() => runtime.call("sendRevision", "7"), /Invalid revision-hint event/);
});

// The runtime gives a module only the actions its manifest requires
// (dependencyCalls in app-runtime.js), so a call through `use` that the
// manifest does not declare is `undefined` in the browser. Fixtures that share
// one flat `use` object hide that, so the module source is checked as well.
const { undeclaredUses } = require("./test/module-use-scan.js");

// Undeclared calls that are known and not fixed yet, by file. Empty since the
// R55-W08 fix; the comparison is exact, so an entry must leave with its fix.
const KNOWN_UNDECLARED_USES = Object.freeze({});

const SCAN_MANIFEST = Object.freeze({ requires: ["declared"] });

// After each of these keywords a "/" opens a regular expression, so the
// backtick inside it must not open a template that hides the next line.
const REGEX_KEYWORDS = ["return", "typeof", "case", "do", "else", "in", "new", "delete", "void", "throw", "instanceof",
  "extends", "default"];

// After each of these names a "/" may divide or open a regular expression.
const AMBIGUOUS_NAMES = ["of", "await", "yield"];

// Each source reaches one undeclared action through a different form.
const REACHED_FORMS = [
  ["a member of this.use", "this.use.direct();", ["direct"]],
  ["an optional member", "use?.optional();", ["optional"]],
  ["use handed over on another object", "actor.use.passed();", ["passed"]],
  ["a line break before the dot", "use\n  .wrapped();", ["wrapped"]],
  ["a comment before the dot", "use /* next */ .commented();", ["commented"]],
  ["spaces around the dot", "use . spaced ();", ["spaced"]],
  ["a quoted computed key", 'use["quoted"]();', ["quoted"]],
  ["an optional quoted computed key", "use?.['optionalQuoted']();", ["optionalQuoted"]],
  ["a template key", "use[`templateKey`]();", ["templateKey"]],
  ["a template expression", "const title = `${this.use.inTemplate()} done`;", ["inTemplate"]],
  ["destructuring, plain and renamed", "const { plain, other: renamed } = this.use;", ["other", "plain"]],
  ["a quoted key in a pattern", 'const { "quotedKey": picked } = this.use;', ["quotedKey"]],
  ["a single-quoted key in a pattern", "const { 'singleKey': picked } = use;", ["singleKey"]],
  ["use destructured from this", "const { use } = this;\nuse.afterDestructuring();", ["afterDestructuring"]],
  ["use destructured in a parameter", "function create({ state, use }) { use.inParameterPattern(); }", ["inParameterPattern"]],
  ["use destructured in a parameter after a derived class",
    "class A extends B {}\nfunction create({ state, use }) { use.afterClass(); }", ["afterClass"]],
  ["use copied onto this with Object.assign", "Object.assign(this, { state, use }, external);\nthis.use.afterAssign();",
    ["afterAssign"]],
  ["use copied from this", "const use = this.use;\nuse.afterCopy();", ["afterCopy"]],
  ["a parameter named use", "function run(use) { use.inParameter(); }", ["inParameter"]],
  ["an action bound to use", "const send = use.reference.bind(this.use);", ["reference"]],
  ["use stored on this", "this.use = use;\nthis.use.afterStore();", ["afterStore"]],
  ["use handed to a local function", "function child(use) { use.inCallee(); }\nchild(this.use);", ["inCallee"]],
  ["a function whose brace is on the next line", "function child(use)\n{ use.inNextLineBrace(); }\nchild(use);", ["inNextLineBrace"]],
  ["use handed to a method of this", "class A { child(use) { use.inMethod(); } run() { this.child(this.use); } }", ["inMethod"]],
  ["a method after a class field that ends in a call",
    "class A extends B { ready = check()\n  child(use) { use.afterField(); }\n  run() { this.child(this.use); } }", ["afterField"]],
  ["use handed through an inherited constructor",
    "class Base { constructor(state, use) { use.inBase(); } }\nclass Child extends Base {}\nnew Child(state, use);", ["inBase"]],
  ["code after a regular expression", "const pattern = /use\\.hidden/;\nuse.afterRegex();", ["afterRegex"]],
  ["a slash in a regular expression class", "const slash = /[/]/;\nuse.afterClass();", ["afterClass"]],
  ["an escaped slash before a backtick in a regular expression",
    "const tick = /\\/`/;\nuse.afterEscape();\nconst other = /`/;", ["afterEscape"]],
  ...REGEX_KEYWORDS.map((keyword) => [`a regular expression after ${keyword}`,
    `${keyword} /\`/.test(s);\nuse.afterKeyword();\nconst tick = /\`/;`, ["afterKeyword"]]),
  ["a division after a property named of", "const share = range.of / use.afterOf() / 2;", ["afterOf"]],
  ["a division after a property named in", "const share = stats.in / use.afterIn() / 2;", ["afterIn"]],
  ["a division after an optional property named in", "const share = range?.in / use.afterOptional() / 2;", ["afterOptional"]],
  ["a division after a private name", "class A { #in = 1; f() { return this.#in / use.afterPrivate() / 2; } }", ["afterPrivate"]],
  ["a division after an index", "const share = totals[0] / use.afterIndex() / 2;", ["afterIndex"]],
  ["a division after a closing parenthesis", "const half = (a + b) / use.afterParenthesis();", ["afterParenthesis"]],
  ["a division after an increment", "const ratio = i++ / use.afterIncrement();", ["afterIncrement"]],
  ["a shebang line", "#!/usr/bin/env node /*\nuse.afterShebang();\n// */", ["afterShebang"]],
  ["a line comment ended by a carriage return", "// note\ruse.afterCarriageReturn();", ["afterCarriageReturn"]],
  ["a line comment ended by CRLF", "// note\r\nuse.afterCrlf();", ["afterCrlf"]],
  ["a line comment ended by a line separator", "// note\u2028use.afterLineSeparator();", ["afterLineSeparator"]],
  ["a line comment ended by a paragraph separator", "// note\u2029use.afterParagraphSeparator();", ["afterParagraphSeparator"]],
  ["a quote in a comment that a carriage return ends", "// it's\ruse.afterQuote();\nconst text = 'x';", ["afterQuote"]]
];

const ALIAS = "an alias or another form the scan cannot follow";
const UNRESOLVED = "handed to a callee the scan cannot resolve";
const HANDED_OUT = "handed out in an object literal";
const opaqueUse = (line, form) => `opaque use on line ${line}: ${form}`;

// Each source reaches use in a form the scan cannot name, so the check fails
// with these reports.
const OPAQUE_FORMS = [
  ["an alias", "actions.declared();\nconst actions = this.use;\nactions.hidden();", [opaqueUse(2, ALIAS)]],
  ["use renamed in a pattern", "const { use: actions } = this;", [opaqueUse(1, ALIAS)]],
  ["use stored with more after it", "actor.use = use && extra;", [opaqueUse(1, ALIAS), opaqueUse(1, ALIAS)]],
  ["use stored on this with more after it", "this.use = use && extra;", [opaqueUse(1, ALIAS), opaqueUse(1, ALIAS)]],
  ["use stored on another object", "registry.use = use;", [opaqueUse(1, ALIAS), opaqueUse(1, ALIAS)]],
  ["use stored on a global", "globalThis.use = use;", [opaqueUse(1, ALIAS), opaqueUse(1, ALIAS)]],
  ["this.use stored on another object", "window.use = this.use;", [opaqueUse(1, ALIAS), opaqueUse(1, ALIAS)]],
  ["use handed to a method in an object literal", "other.configure({ use });", [opaqueUse(1, HANDED_OUT)]],
  ["use returned in an object literal", "function expose() { return { use }; }", [opaqueUse(1, HANDED_OUT)]],
  ["use exported in an object literal", "module.exports = { use };", [opaqueUse(1, HANDED_OUT)]],
  ["use kept in an object literal and handed on", "const box = { use };\nother.configure(box);", [opaqueUse(1, HANDED_OUT)]],
  ["use copied onto another object with Object.assign", "Object.assign(other, { use });", [opaqueUse(1, HANDED_OUT)]],
  ["use in a parameter's default object", "function run(actions = { use }) { actions.use.declared(); }",
    [opaqueUse(1, HANDED_OUT)]],
  ["use copied onto this by another assign", "kit.Object.assign(this, { use });", [opaqueUse(1, HANDED_OUT)]],
  ["a computed key", "use[name]();", [opaqueUse(1, "a computed key")]],
  ["an optional computed key", "use?.[name]();", [opaqueUse(1, "a computed key")]],
  ["a private name on use", "class A { #secret = 1; read(use) { return use.#secret; } }", [opaqueUse(1, "a computed key")]],
  ["a computed key built from a literal", 'use["declared" + suffix]();', [opaqueUse(1, "a computed key")]],
  ["the line after a block comment", "/* one\n   two */ use[name]();", [opaqueUse(2, "a computed key")]],
  ["the line after a template that spans lines", "const text = `one\ntwo`;\nuse[name]();", [opaqueUse(3, "a computed key")]],
  ["the line after a string continued over a line break", "const text = 'a\\\nb';\nuse[name]();", [opaqueUse(3, "a computed key")]],
  ["the line after a string continued over CRLF", "const text = 'a\\\r\nb';\r\nuse[name]();", [opaqueUse(3, "a computed key")]],
  ["the line after carriage-return line ends", "// a\r// b\ruse[name]();", [opaqueUse(3, "a computed key")]],
  ["the line after a line separator in a string", "const text = 'a\u2028b';\nuse[name]();", [opaqueUse(3, "a computed key")]],
  ["the line after a string continued over a line separator", "const text = 'a\\\u2028b';\nuse[name]();",
    [opaqueUse(3, "a computed key")]],
  ["the line after a line separator", "ready();\u2028use[name]();", [opaqueUse(2, "a computed key")]],
  ["a quoted key named use", "this['use'].hidden();", [opaqueUse(1, "a quoted key named use")]],
  ["a template key named use", "this[`use`].hidden();", [opaqueUse(1, "a quoted key named use")]],
  ["a computed key named use in a pattern", "const { ['use']: actions } = this;", [opaqueUse(1, "a quoted key named use")]],
  ["a quoted key named use in a pattern", 'const { "use": actions } = this;', [opaqueUse(1, "a quoted key named use")]],
  ["a quoted key named use after a comma in a pattern", 'const { declared, "use": actions } = this;',
    [opaqueUse(1, "a quoted key named use")]],
  ["an escaped key on this", 'this["u\\x73e"].hidden();', [opaqueUse(1, "a quoted key with an escape")]],
  ["an escaped key in a pattern", 'const { "hid\\x64en": picked } = use;', [opaqueUse(1, "a quoted key with an escape")]],
  ["an escaped key on use", 'use["hid\\x64en"]();', [opaqueUse(1, "a computed key"), opaqueUse(1, "a quoted key with an escape")]],
  ["an escaped template key on use", "use[`hid\\x64en`]();", [opaqueUse(1, "a computed key"), opaqueUse(1, "a quoted key with an escape")]],
  ["a rest pattern", "const { declared, ...rest } = use;", [opaqueUse(1, "a rest pattern")]],
  ["a computed key in a pattern", "const { [name]: picked } = use;", [opaqueUse(1, "a computed key in a pattern")]],
  ["a numeric key in a pattern", "const { 0: first } = use;", [opaqueUse(1, "a key the scan cannot read in a pattern")]],
  ["a spread", "const copy = { ...this.use };", [opaqueUse(1, "a spread")]],
  ["use read off a call result", "const actions = actorFor(state).use;", [opaqueUse(1, "a property of an expression")]],
  ["a with statement", "with (use) { hidden(); }", [opaqueUse(1, "a with statement")]],
  ["a callee outside the module", 'Reflect.get(use, "hidden")();', [opaqueUse(1, UNRESOLVED)]],
  ["a promise handler", "promise.catch(use);", [opaqueUse(1, UNRESOLVED)]],
  ["a method of another object", "class A { render(use) { use.declared(); } }\nother.render(use);", [opaqueUse(2, UNRESOLVED)]],
  ["a parent class built by a call", "class A extends mixin(use) {}", [opaqueUse(1, UNRESOLVED)]],
  ["a parent class built by a method call", "class A extends kit.mixin(use) {}", [opaqueUse(1, UNRESOLVED)]],
  ["a parent class built by a computed callee", 'class A extends kits["mixin"](use) {}', [opaqueUse(1, UNRESOLVED)]],
  ["a parent class built by a parenthesised callee", "class A extends (0, mixin)(use) {}", [opaqueUse(1, UNRESOLVED)]],
  ["a parent class built by a curried call", "class A extends mixin(a)(use) {}", [opaqueUse(1, UNRESOLVED)]],
  ["a parent class built by an indexed callee", "class A extends mixins[0](use) {}", [opaqueUse(1, UNRESOLVED)]],
  ["a parent class built by new", "class A extends new Factory(use) {}", [opaqueUse(1, UNRESOLVED)]],
  ["a parent class built by an indexed member", "class A extends kit.mixins[0](use) {}", [opaqueUse(1, UNRESOLVED)]],
  ["a parent class built by an optional indexed member", "class A extends kit?.mixins[0](use) {}", [opaqueUse(1, UNRESOLVED)]],
  ["a method of a property named this", "class A { render(use) { use.declared(); } }\nother.this.render(use);", [opaqueUse(2, UNRESOLVED)]],
  ["a call followed by a block on the next line", "handOff(use)\n{ const ready = true; }", [opaqueUse(1, UNRESOLVED)]],
  ["a method call followed by a block", "other.run(use) { ready(); }", [opaqueUse(1, UNRESOLVED)]],
  ["use bound as a later argument", "const send = use.declared.bind(null, use);", [opaqueUse(1, UNRESOLVED)]],
  ["use bound as this of another object's method", "const send = other.run.bind(use);", [opaqueUse(1, UNRESOLVED)]],
  ["a parameter with another name", "function child(actions) { actions.hidden(); }\nchild(use);",
    [opaqueUse(2, "handed to parameter 1 of child under another name")]],
  ["two declarations, one with another name",
    "function outer() { function child(use) { use.declared(); } }\nfunction child(actions) { actions.hidden(); }\nchild(use);",
    [opaqueUse(3, "handed to parameter 1 of child under another name")]],
  ["a parent constructor with another name",
    "class Base { constructor(actions) { actions.hidden(); } }\nclass Child extends Base { constructor(use) { super(use); } }",
    [opaqueUse(2, "handed to parameter 1 of super under another name")]]
];

// None of these sources reaches an undeclared action.
const LOOKALIKES = [
  ["a line comment", "// use.inLineComment();"],
  ["a block comment", "/* use.inBlockComment();\n   use.onSecondLine(); */"],
  ["a double-quoted string", 'const text = "use.inString()";'],
  ["a single-quoted string with an escaped quote", "const text = 'it\\'s use.inSingle()';"],
  ["template text", "const text = `use.inTemplateText() ${count}`;"],
  ["a regular expression", "if (/use\\.inRegex/.test(text)) count += 1;"],
  ["a regular expression that opens the source", "/use\\.atStart/.test(text);"],
  ["names that contain use", "reuse.cached(); excuse.given(); this.used.count(); user.useful();"],
  ["the strict-mode directive", '"use strict";'],
  ["the word use as a value", 'log("use"); const word = ready ? "use" : "skip"; const words = ["use", "skip"];'],
  ["a call of a function named use", "use(declared);"],
  ["a condition on use", "if (this.use) { run(); } while (use) { run(); } switch (use) { default: run(); }"],
  ["conditions on use with the brace on the next line",
    "if (use)\n{ run(); }\nwhile (use)\n{ run(); }\nswitch (use)\n{ default: run(); }\ntry { run(); } catch (use)\n{ report(); }"],
  ["an optional call of a function named use", "use?.();"],
  ["an arrow parameter named use", "items.forEach(use => use.declared());"],
  ["a caught error named use", "try { run(); } catch (use) { report(); }"],
  ["a decrement compared with a value", "while (count-->limit) run();"],
  ["a declared action", "this.use.declared();"]
];

// Source the lexer cannot read safely; each throws instead of passing.
const UNREADABLE_SOURCES = [
  ["an unterminated string", 'const text = "open;\nuse.hidden();', /unterminated string on line 1/],
  ["a string that a later line closes", '"open;\nuse.hidden();\n";', /unterminated string on line 1/],
  ["an unterminated comment", "/* open\nuse.hidden();", /unterminated comment on line 1/],
  ["an unterminated template", "const text = `open ${use.hidden()};", /unterminated template/],
  ["a regular expression broken by an escaped line break", "const pattern = /a\\\nuse.hidden(); /;",
    /unterminated regular expression on line 1/],
  ["a regular expression broken by a line separator", "const pattern = /a\u2028use.hidden(); /;",
    /unterminated regular expression on line 1/],
  ["a regular expression broken by an escaped paragraph separator", "const pattern = /a\\\u2029use.hidden(); /;",
    /unterminated regular expression on line 1/],
  ["an unclosed block", "function run() { use.declared();", /unbalanced braces/],
  ["an unclosed parenthesis", "run(use.declared();", /unclosed \( on line 1/],
  ["mismatched brackets", "run(use.declared(]);", /unbalanced \] on line 1/],
  ["an escaped identifier", "\\u0075se.hidden();", /escape outside a literal on line 1/],
  ["an escaped property", "this.\\u0075se.hidden();", /escape outside a literal on line 1/],
  ["a brace escape", "\\u{75}se.hidden();", /escape outside a literal on line 1/],
  ["an HTML-like comment", "<!-- /*\nuse.hidden();\n// */", /HTML-like comment on line 1/],
  ["an HTML-like closing comment", "ready();\n--> /*\nuse.hidden();\n// */", /HTML-like comment on line 2/],
  ["an HTML-like closing comment that opens the source", "--> /*\nuse.hidden();\n// */", /HTML-like comment on line 1/],
  ["a regular expression after a statement head", "if (ok) /`/.test(s);\nuse.hidden();\nconst tick = /`/;",
    /a "\/" on line 1 may open a regular expression/],
  ["a comment opener in a regular expression after a statement head", "if (ok) /a\\/*/.test(s);\nuse.hidden();\nconst any = /x*/;",
    /a "\/" on line 1 may open a regular expression/],
  ["a regular expression after a block", "function f() {}\n/`/.test(s);\nuse.hidden();\nconst tick = /`/;",
    /a "\/" on line 2 may open a regular expression/],
  ["a quote pair in a regular expression after a block", "if (a) {}\n/'/.test(s) && use.hidden() && /'/.test(t);",
    /a "\/" on line 2 may open a regular expression/],
  ["a slash pair after an increment", "i++ / use.hidden() / 2;", /a "\/" on line 1 may open a regular expression/],
  ...AMBIGUOUS_NAMES.map((name) => [`a slash pair after ${name}`, `const share = ${name} / use.hidden() / 2;`,
    /a "\/" on line 1 may open a regular expression/])
];

test("the undeclared-use check names every action a module reaches through use", () => {
  for (const [form, moduleSource, expected] of REACHED_FORMS) {
    assert.deepEqual(undeclaredUses(moduleSource, SCAN_MANIFEST), expected, form);
  }
});

test("the undeclared-use check fails on forms of use it cannot name", () => {
  for (const [form, moduleSource, expected] of OPAQUE_FORMS) {
    assert.deepEqual(undeclaredUses(moduleSource, SCAN_MANIFEST), expected, form);
  }
});

test("the undeclared-use check ignores comments, strings and property lookalikes", () => {
  for (const [form, moduleSource] of LOOKALIKES) {
    assert.deepEqual(undeclaredUses(moduleSource, SCAN_MANIFEST), [], form);
  }
  assert.deepEqual(undeclaredUses(LOOKALIKES.map(([, moduleSource]) => moduleSource).join("\n"), SCAN_MANIFEST), []);
});

test("the undeclared-use check throws on source it cannot read instead of passing it", () => {
  for (const [form, moduleSource, message] of UNREADABLE_SOURCES) {
    assert.throws(() => undeclaredUses(moduleSource, SCAN_MANIFEST), message, form);
  }
});

// A module the scan cannot read fails with the file name in the error.
function scanModule(file, moduleSource, manifest) {
  try {
    return undeclaredUses(moduleSource, manifest);
  } catch (error) {
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
}

test("a module the undeclared-use check cannot read is named in the failure", () => {
  assert.throws(() => scanModule("app-example.js", "i++ / use.hidden() / 2;", SCAN_MANIFEST),
    { message: /^app-example\.js: module-use-scan: a "\/" on line 1 may open a regular expression/ });
});

test("every action a module calls through use is declared in its manifest", () => {
  for (const [index, file] of moduleFiles.entries()) {
    assert.deepEqual(scanModule(file, source(file), browserModules[index].manifest), KNOWN_UNDECLARED_USES[file] || [],
      `${file} calls actions that its manifest does not require`);
  }
});

test("browser runtime fails closed on undeclared or unavailable dependencies", () => {
  const missing = {
    manifest: {
      name: "missing", externals: [], requires: ["absent"], provides: ["ready"],
      emits: [], listens: []
    },
    create() { return { ready: () => true }; }
  };
  const builder = runtimeHost.createRuntime({ state: {}, externals: {} });
  builder.install(missing);
  assert.throws(() => builder.finalize(), /missing dependency is unavailable: absent/);
  assert.throws(() => runtimeHost.validateManifest({ name: "bad", provides: ["x", "x"] }),
    /contains duplicates/);
});

test("composition facade contains wiring while deep modules own side effects and policy adapters", () => {
  const composition = source("app.js");
  const storage = source("app-storage.js");
  const state = source("app-state.js");
  const sync = source("app-sync.js");
  const bootstrap = source("app-bootstrap.js");
  const session = source("app-session.js");
  const view = source("app-view.js");
  assert.doesNotMatch(composition, /indexedDB\.(?:open|deleteDatabase)|\.transaction\(|new host\.EventSource/);
  assert.doesNotMatch(composition, /\/api\/v1\/(?:sync|me|bootstrap|account|auth)/);
  assert.doesNotMatch(composition, /state\.(?:authenticated|csrfToken|sessionIdentityValidated)\s*=/);
  assert.doesNotMatch(composition, /call\(application, "clearLocalData"\)/);
  assert.doesNotMatch(composition, /\.textContent\s*=|\.hidden\s*=/);
  assert.match(storage, /this\.host\.indexedDB\.open\(DB_NAME, DB_VERSION\)/);
   assert.match(state, /this\.syncStorage\.projectWorkspace\(/);
  assert.match(sync, /this\.syncStorage\.reconcileState\(/);
   assert.match(bootstrap, /this\.syncStorage\.bootstrapWorkspace\(/);
  assert.match(bootstrap, /this\.syncStorage\.validatePendingForSend\(/);
  assert.match(session, /new this\.host\.EventSource\("\/api\/v1\/stream"\)/);
  assert.match(session, /"\/api\/v1\/(?:me|account|auth\/logout)"/);
  assert.match(session, /async clearPendingLogoutData\(identity, issuer\)/);
  assert.match(session, /async initializeSession\(issuer = this\.use\.captureAccountContext\(\)\)/);
  assert.match(view, /document\.createElement\(/);
  assert.match(view, /renderDeviceMark\(\)/);
});

test("responsibility modules expose bounded class composition without blanket exceptions", () => {
  const expectedClasses = new Map([
    ["app-state.js", ["LanguageCatalog", "TrustedClock", "SharedTaskCore", "OwnerStateProjector"]],
    ["app-storage.js", ["DatabaseConnection", "LocalStateRepository", "MutationRepository", "PendingTaskDeletionMarkers"]],
    ["app-actions.js", ["CompletionPlanPolicy", "ActionMutations", "TimerLifecycle"]],
    ["app-sync.js", ["SyncResponseReconciler", "SyncCoordinator"]],
    ["app-bootstrap.js", ["BootstrapSubmission", "BootstrapPreparation"]],
    ["app-session.js", ["RevisionStream", "SessionLifecycle"]],
    ["app-view.js", ["PreferenceView", "TimerView", "ActivityView", "AccountView", "ViewEventInstaller"]]
  ]);
  for (const [file, classes] of expectedClasses) {
    const moduleSource = source(file);
    assert.doesNotMatch(moduleSource, /size-exception:/, `${file} must not blanket-exempt composition`);
    for (const className of classes) {
      assert.match(moduleSource, new RegExp(`class ${className}\\b`), `${file} must own ${className}`);
    }
  }
});

test("completion phase decisions cross the typed storage-owned SharedCore seam", () => {
  const actions = source("app-actions.js");
  assert.doesNotMatch(actions, /class TimerPhasePolicy\b/);
  assert.match(actions, /syncStorage\.finishAppliedPlan\(/);
  assert.doesNotMatch(actions, /completedFocusRounds\s*%\s*4|projectedHistory\s*=|nextBreakPhase\(/);
});

test("state collaborators isolate mutable language catalogs per runtime", () => {
  const createActions = () => browserModules[0].create({
    state: {},
    external: {
      host: {}, sharedCoreHost: {}, syncStorage: {},
      syncCore: { compareTimerCommands: () => 0 }
    },
    use: {}
  });
  const first = createActions();
  const second = createActions();
  first.setI18nForTest({ t: (key) => `first:${key}` });
  second.setI18nForTest({ t: (key) => `second:${key}` });
  assert.equal(first.tr("phase.focus"), "first:phase.focus");
  assert.equal(second.tr("phase.focus"), "second:phase.focus");
});

test("revision stream reuses one bound callback and isolates streams per runtime", () => {
  const streams = [];
  class FakeEventSource {
    constructor(url) { this.url = url; this.listeners = new Map(); streams.push(this); }
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    close() { this.closed = true; }
  }
  const createActions = (emit) => {
    const state = { sessionIdentityValidated: true, authenticated: true, user: incarnationFixture.accountUser("user-1") };
    return browserModules[5].create({ state, external: {
      host: { EventSource: FakeEventSource, navigator: { onLine: true } },
      syncCore: incarnationFixture.sync, syncStorage: {}, elements: {}
    }, use: { needsBootstrapResolution: () => false,
      captureAccountContext: () => incarnationFixture.captureAccountContext(state) }, emit });
  };
  const revisions = [];
  const first = createActions((name, value) => revisions.push([name, value]));
  const second = createActions(() => {});
  first.openRevisionStream();
  second.openRevisionStream();
  assert.equal(streams[0].url, "/api/v1/stream");
  assert.strictEqual(streams[0].onmessage, streams[0].listeners.get("revision"));
  assert.notStrictEqual(streams[0].onmessage, streams[1].onmessage);
  streams[0].onmessage({ data: '{"revision":12}' });
  assert.deepEqual(revisions, [["revision-hint", { revision: 12 }]]);
});

test("HTML loads declared modules before composition and service worker caches each asset", () => {
  const html = source("app.html");
  const worker = source("sw.js");
  let priorIndex = -1;
  const scriptVersions = {
    "app.js": 58,
    "app-state.js": 18,
    "app-storage.js": 19,
    "app-actions.js": 18, "app-sync.js": 16, "app-bootstrap.js": 10,
    "app-session.js": 20, "timer-preferences.js": 3, "app-view.js": 49
  };
  for (const file of ["app-runtime.js", "account-operation.js", "browser-push.js", ...moduleFiles, "app.js"]) {
    const version = scriptVersions[file] || 1;
    const asset = `/${file}?v=${version}`;
    // The closing quote keeps ?v=4 from also matching ?v=45.
    const index = html.indexOf(`${asset}"`);
    assert.ok(index > priorIndex, `${asset} must load after its dependencies`);
    assert.match(worker, new RegExp(`"${asset.replace(/[.?]/g, "\\$&")}"`));
    priorIndex = index;
  }
});

test("S48 loadSharedCore retries after rejection and caches success", async () => {
  const stateModule = require("./app-state.js");
  const core = { taskIdentity: ({ title }) => ({ id: "task-1", title }) };
  let loads = 0;
  const sharedCoreHost = { SharedCore: { load: async () => {
    loads += 1;
    if (loads === 1) throw new Error("core offline");
    return core;
  } } };
  const actions = stateModule.create({
    state: {}, external: { host: {}, sharedCoreHost, syncCore: { compareTimerCommands: () => 0 }, syncStorage: {} }, use: {}
  });
  await assert.rejects(() => actions.loadSharedCore(), /core offline/);
  assert.strictEqual(await actions.loadSharedCore(), core);
  assert.strictEqual(await actions.loadSharedCore(), core);
  assert.equal(loads, 2);
});
