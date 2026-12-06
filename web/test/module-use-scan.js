"use strict";

// Finds the actions a browser module reaches through its `use` object. The
// runtime gives a module only the actions its manifest requires
// (dependencyCalls in app-runtime.js), so every name found here must be
// declared there.
//
// The scan reads tokens, not text: comments, strings, template text and
// regular expressions are not code, and a line break, a space or a comment
// before the dot does not hide an access. Every JavaScript line terminator
// (LF, CR, CRLF, U+2028, U+2029) ends a line comment and counts as a line.
// The scan follows `use` through bindings that keep its name (a parameter,
// `{ use }` in a pattern or a parameter list, `Object.assign(this, { use })`,
// `this.use = use`, `const use = this.use`) and through a call whose local
// declaration names the parameter `use`. Every other form of the identifier
// `use` and every quoted key "use" (an alias, a computed key, a spread, a rest
// pattern, `this["use"]`, a `with` statement, `{ use }` in any other object
// literal, `use` stored on an object other than `this`, `use` handed to a
// callee under another name or to one the scan cannot resolve, such as a
// parent class built by any call) is reported as an opaque use, so it fails
// the manifest check instead of slipping past it.
//
// The lexer throws instead of guessing: on a `\` outside a string, template or
// regular expression (an escaped identifier could spell `use`), on an
// HTML-like comment (`<!--`, or `-->` at the start of a line), on unbalanced
// or mismatched brackets, on an unterminated literal, and on a `/` that could
// open a regular expression as well as divide (after `)`, `}`, `++`, `--`,
// `of`, `await` or `yield`) when another `/` follows on its line. A regular
// expression always closes on its own line, so a `/` read as a division there
// cannot hide code.
//
// Known silent limits, which no token scan can close: `use` reached through a
// computed key on another object that is not one plain literal (`this[key]`,
// `this["u" + "se"]`, `this[("use")]`), through reflection or whole-object
// copies (`Reflect.get(this, key)`, `Object.values(this)`, `{ ...this }`),
// through `arguments`, through `eval` and `Function`, or through a callee
// whose name is rebound after the declaration the scan resolves it to (calls
// resolve by name, not by scope). Loud over-reports: any `.use` property
// counts as the module's `use`, a quoted key "use" anywhere is opaque, `{ use }`
// in any object literal outside the three binding forms and `use` stored on
// any object but `this` are opaque even when the receiver is harmless, a `/`
// after `)` with another `/` on its line throws, and a method whose `{` sits
// on the line after its parameters is not followed as a declaration.

// JavaScript ends a line at LF, CR, CRLF, U+2028 and U+2029. The lexer turns
// CR and CRLF into LF first, so these two patterns cover the rest.
const LINE_BREAK = /[\n\u2028\u2029]/;
const LINE_BREAKS = /[\n\u2028\u2029]/g;
const OPENERS = new Map([["(", ")"], ["[", "]"], ["{", "}"], ["${", "}"]]);
const CLOSERS = new Set([")", "]", "}"]);
const REGEX_AFTER_NAMES = new Set([
  "return", "typeof", "case", "do", "else", "in", "new", "delete", "void", "throw", "instanceof", "extends", "default"
]);
// A keyword that may also be a variable name, or a token that may end an
// expression as well as a statement head or a block.
const SLASH_AMBIGUOUS_NAMES = new Set(["of", "await", "yield"]);
const SLASH_AMBIGUOUS_PUNCTUATORS = new Set([")", "}", "++", "--"]);
const CONDITION_HEADS = new Set(["if", "while", "switch", "catch"]);
const PUNCTUATORS = [
  ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>"
];

class ModuleLexer {
  constructor(source) {
    Object.assign(this, { source: source.replace(/\r\n?/g, "\n"), index: 0, line: 1, tokens: [], curlies: [] });
  }

  tokenize() {
    if (this.source.startsWith("#!")) this.skipLine();
    while (this.index < this.source.length) this.step();
    if (this.curlies.length) throw new Error("module-use-scan: unbalanced braces");
    return this.tokens;
  }

  step() {
    const { source, index } = this;
    const char = source[index];
    const next = source[index + 1];
    if (LINE_BREAK.test(char)) { this.line += 1; this.index += 1; }
    else if (/\s/.test(char)) this.index += 1;
    else if (char === "/" && next === "/") this.skipLine();
    else if (char === "/" && next === "*") this.skipBlockComment();
    else if (this.opensHtmlComment()) throw new Error(`module-use-scan: HTML-like comment on line ${this.line}`);
    else if (char === '"' || char === "'") this.readQuoted(char);
    else if (char === "`") { this.index += 1; this.readTemplate(); }
    else if (char === "/") this.readSlash();
    else if (char === "\\") throw new Error(`module-use-scan: escape outside a literal on line ${this.line}`);
    else if (/[A-Za-z_$]/.test(char)) this.push("name", this.readWhile(/[\w$]/));
    else if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(next))) this.push("number", this.readWhile(/[\w.]/));
    else this.readPunctuator();
  }

  push(type, value, escaped = false) {
    this.tokens.push({ type, value, line: this.line, escaped });
  }

  readWhile(pattern) {
    const start = this.index;
    while (this.index < this.source.length && pattern.test(this.source[this.index])) this.index += 1;
    return this.source.slice(start, this.index);
  }

  lineEnd() {
    LINE_BREAKS.lastIndex = this.index;
    return LINE_BREAKS.exec(this.source)?.index ?? this.source.length;
  }

  skipLine() {
    this.index = this.lineEnd();
  }

  // A script treats `<!--`, and `-->` at the start of a line, as a line
  // comment; read as code it could open a block comment or a string.
  opensHtmlComment() {
    if (this.source.startsWith("<!--", this.index)) return true;
    const previous = this.tokens.at(-1);
    return this.source.startsWith("-->", this.index) && (!previous || previous.line < this.line);
  }

  skipBlockComment() {
    const end = this.source.indexOf("*/", this.index + 2);
    if (end < 0) throw new Error(`module-use-scan: unterminated comment on line ${this.line}`);
    this.line += (this.source.slice(this.index, end).match(LINE_BREAKS) || []).length;
    this.index = end + 2;
  }

  // Skips the character after a `\` and counts it when it is a line break.
  skipEscaped() {
    this.index += 1;
    if (LINE_BREAK.test(this.source[this.index])) this.line += 1;
  }

  // Keeps the text between the quotes with each escape reduced to the escaped
  // character. The token is marked escaped, because `\x73` is not `x73`.
  readQuoted(quote) {
    const line = this.line;
    let value = "";
    let escaped = false;
    for (this.index += 1; this.index < this.source.length; this.index += 1) {
      const char = this.source[this.index];
      if (char === quote) { this.index += 1; this.tokens.push({ type: "literal", value, line, escaped }); return; }
      if (char === "\n") break;
      if (char === "\u2028" || char === "\u2029") this.line += 1;
      if (char === "\\") { this.skipEscaped(); escaped = true; }
      value += this.source[this.index];
    }
    throw new Error(`module-use-scan: unterminated string on line ${line}`);
  }

  // Template text is a literal; each `${` opens code that ends at its `}`.
  readTemplate() {
    let value = "";
    let escaped = false;
    for (; this.index < this.source.length; this.index += 1) {
      const char = this.source[this.index];
      if (char === "`") { this.push("literal", value, escaped); this.index += 1; return; }
      if (char === "$" && this.source[this.index + 1] === "{") {
        this.push("literal", value, escaped);
        this.push("punct", "${");
        this.curlies.push("${");
        this.index += 2;
        return;
      }
      if (LINE_BREAK.test(char)) this.line += 1;
      if (char === "\\") { this.skipEscaped(); escaped = true; }
      value += this.source[this.index];
    }
    throw new Error(`module-use-scan: unterminated template on line ${this.line}`);
  }

  // "regex", "division", or "either" when the previous token allows both.
  slashKind() {
    const previous = this.tokens.at(-1);
    if (!previous) return "regex";
    if (previous.type === "name") {
      const before = this.tokens.at(-2);
      if (before?.type === "punct" && [".", "?.", "#"].includes(before.value)) return "division";
      if (SLASH_AMBIGUOUS_NAMES.has(previous.value)) return "either";
      return REGEX_AFTER_NAMES.has(previous.value) ? "regex" : "division";
    }
    if (previous.type !== "punct") return "division";
    if (SLASH_AMBIGUOUS_PUNCTUATORS.has(previous.value)) return "either";
    return previous.value === "]" ? "division" : "regex";
  }

  readSlash() {
    const kind = this.slashKind();
    if (kind === "regex") { this.push("regex", this.readRegex()); return; }
    if (kind === "either" && this.source.slice(this.index + 1, this.lineEnd()).includes("/")) {
      throw new Error(`module-use-scan: a "/" on line ${this.line} may open a regular expression; `
        + 'put the left operand in a variable or move the other "/" to another line');
    }
    this.readPunctuator();
  }

  readRegex() {
    const start = this.index;
    let inClass = false;
    for (this.index += 1; this.index < this.source.length; this.index += 1) {
      const char = this.source[this.index];
      if (LINE_BREAK.test(char)) break;
      if (char === "\\") { this.index += 1; if (LINE_BREAK.test(this.source[this.index])) break; }
      else if (char === "[") inClass = true;
      else if (char === "]") inClass = false;
      else if (char === "/" && !inClass) {
        this.index += 1;
        this.readWhile(/[a-z]/i);
        return this.source.slice(start, this.index);
      }
    }
    throw new Error(`module-use-scan: unterminated regular expression on line ${this.line}`);
  }

  readPunctuator() {
    const value = PUNCTUATORS.find((candidate) => this.source.startsWith(candidate, this.index)) || this.source[this.index];
    this.index += value.length;
    if (value === "{") this.curlies.push("{");
    if (value === "}") {
      if (!this.curlies.length) throw new Error(`module-use-scan: unbalanced brace on line ${this.line}`);
      if (this.curlies.pop() === "${") { this.push("punct", "}"); this.readTemplate(); return; }
    }
    this.push("punct", value);
  }
}

// `pair` maps each bracket to its partner; `parent` maps each token to the
// innermost bracket that contains it (-1 at the top level).
function bracketStructure(tokens) {
  const pair = new Array(tokens.length).fill(-1);
  const parent = new Array(tokens.length).fill(-1);
  const open = [];
  tokens.forEach((token, index) => {
    parent[index] = open.length ? open.at(-1) : -1;
    if (token.type !== "punct") return;
    if (OPENERS.has(token.value)) open.push(index);
    else if (CLOSERS.has(token.value)) {
      const start = open.pop();
      if (start === undefined || OPENERS.get(tokens[start].value) !== token.value) {
        throw new Error(`module-use-scan: unbalanced ${token.value} on line ${token.line}`);
      }
      pair[start] = index;
      pair[index] = start;
      parent[index] = open.length ? open.at(-1) : -1;
    }
  });
  if (open.length) throw new Error(`module-use-scan: unclosed ${tokens[open.at(-1)].value} on line ${tokens[open.at(-1)].line}`);
  return { pair, parent };
}

class UseScan {
  constructor(source) {
    this.tokens = new ModuleLexer(source).tokenize();
    Object.assign(this, bracketStructure(this.tokens));
    this.names = new Set();
    this.opaque = [];
  }

  run() {
    this.tokens.forEach((token, index) => {
      if (token.type === "name" && token.value === "use") this.classify(index);
      if (token.type === "literal") this.checkQuotedKey(index);
    });
    return { names: this.names, opaque: this.opaque };
  }

  punct(index, value) {
    return this.tokens[index]?.type === "punct" && this.tokens[index].value === value;
  }

  nameAt(index, value) {
    return this.tokens[index]?.type === "name" && (value === undefined || this.tokens[index].value === value);
  }

  flag(index, form) {
    this.opaque.push(`opaque use on line ${this.tokens[index].line}: ${form}`);
  }

  classify(index) {
    const member = this.memberAfter(index);
    if (member === null) return this.flag(index, "a computed key");
    if (member !== undefined) return this.names.add(member);
    // A call of something named `use`: the runtime's `use` is not callable.
    if (this.punct(index + 1, "(") || (this.punct(index + 1, "?.") && this.punct(index + 2, "("))) return undefined;
    const start = this.chainStart(index);
    if (start < 0) return this.flag(index, "a property of an expression");
    if (start === index && this.isShorthand(index)) {
      return this.keepsShorthand(index) ? undefined : this.flag(index, "handed out in an object literal");
    }
    if (start === index && this.punct(index + 1, "=>")) return undefined;
    if (this.punct(start - 1, "...")) return this.flag(index, "a spread");
    if (this.copiesUse(start, index)) return undefined;
    if (this.readDestructuring(start, index)) return undefined;
    if (this.inList(start, index)) return this.checkListEntry(start, index);
    return this.flag(index, "an alias or another form the scan cannot follow");
  }

  // A quoted key can name `use` without the identifier (`this["use"]`,
  // `{ "use": actions } = this`), and an escape can spell any key.
  checkQuotedKey(index) {
    const computed = this.punct(index - 1, "[") && this.pair[index - 1] === index + 1;
    const property = this.punct(index + 1, ":") && (this.punct(index - 1, "{") || this.punct(index - 1, ","));
    if (!computed && !property) return;
    if (this.tokens[index].value === "use") this.flag(index, "a quoted key named use");
    else if (this.tokens[index].escaped) this.flag(index, "a quoted key with an escape");
  }

  // The action name after `use`, null for a key the scan cannot read, and
  // undefined when no member access follows.
  memberAfter(index) {
    let next = index + 1;
    if (this.punct(next, ".")) return this.nameAt(next + 1) ? this.tokens[next + 1].value : null;
    if (this.punct(next, "?.")) {
      if (this.nameAt(next + 1)) return this.tokens[next + 1].value;
      next += 1;
    }
    if (!this.punct(next, "[")) return undefined;
    const key = this.tokens[next + 1];
    return key?.type === "literal" && !key.escaped && this.pair[next] === next + 2 ? key.value : null;
  }

  // The first token of `a.b.use`, or -1 when the chain starts with a call or
  // an index.
  chainStart(index) {
    let start = index;
    while (this.punct(start - 1, ".") || this.punct(start - 1, "?.")) {
      if (!this.nameAt(start - 2)) return -1;
      start -= 2;
    }
    return start;
  }

  // `{ use }` keeps the name: a destructured binding or a shorthand property.
  isShorthand(index) {
    const parent = this.parent[index];
    return this.punct(parent, "{") && (this.punct(index - 1, "{") || this.punct(index - 1, ","))
      && (this.punct(index + 1, ",") || this.punct(index + 1, "}"));
  }

  // `{ use }` keeps the name only where it binds `use` again: in a pattern, in
  // a parameter list, or in `Object.assign(this, { use })`. Any other object
  // literal hands `use` to code the scan does not follow.
  keepsShorthand(index) {
    const open = this.parent[index];
    const list = this.parent[open];
    if (this.punct(this.pair[open] + 1, "=")) return true;
    const entry = this.punct(open - 1, "(") || this.punct(open - 1, ",");
    if (entry && this.punct(list, "(") && this.isParameterList(list)) return true;
    return this.punct(open - 1, ",") && this.nameAt(open - 2, "this") && this.punct(open - 3, "(")
      && this.nameAt(open - 4, "assign") && this.punct(open - 5, ".") && this.nameAt(open - 6, "Object")
      && !this.isMember(open - 6);
  }

  // `this.use` or a plain `use`: a store target that keeps `use` in the module.
  isOwnUse(start, index) {
    if (start === index) return true;
    return start === index - 2 && this.nameAt(start, "this") && this.punct(start + 1, ".");
  }

  // The end of a plain `a.b.use` chain that starts at `start`, or -1.
  chainEnd(start) {
    let end = start;
    if (!this.nameAt(end)) return -1;
    while ((this.punct(end + 1, ".") || this.punct(end + 1, "?.")) && this.nameAt(end + 2)) end += 2;
    return end;
  }

  endsStatement(index) {
    return [";", ",", ")", "}"].some((value) => this.punct(index, value));
  }

  // `this.use = use;` and `const use = this.use;` keep the name on both sides.
  // A store on any other object (`registry.use = use`) hands `use` out.
  copiesUse(start, index) {
    if (this.punct(index + 1, "=")) {
      const end = this.chainEnd(index + 2);
      return this.isOwnUse(start, index) && end > 0 && this.tokens[end].value === "use" && this.endsStatement(end + 1);
    }
    if (!this.punct(start - 1, "=") || !this.nameAt(start - 2, "use") || !this.endsStatement(index + 1)) return false;
    if (this.punct(start - 3, ".")) return this.isOwnUse(start - 4, start - 2);
    return ["const", "let", "var"].some((keyword) => this.nameAt(start - 3, keyword));
  }

  // `use.name.bind(use)` binds an action that is already recorded.
  bindsAction(open, position) {
    return position === 0 && this.nameAt(open - 1, "bind") && this.punct(open - 2, ".") && this.nameAt(open - 3)
      && (this.punct(open - 4, ".") || this.punct(open - 4, "?.")) && this.nameAt(open - 5, "use");
  }

  // `const { a, "b": c } = use;` reaches `a` and `b`. A rest pattern, a
  // computed or numeric key is opaque; checkQuotedKey reports an escaped one.
  readDestructuring(start, index) {
    if (!this.punct(start - 1, "=") || !this.punct(start - 2, "}")) return false;
    if (!this.endsStatement(index + 1)) return false;
    const open = this.pair[start - 2];
    for (let position = open + 1; position < start - 2; position += 1) {
      const leading = this.punct(position - 1, "{") || this.punct(position - 1, ",");
      if (this.parent[position] === open && leading) this.readPatternKey(position, index);
    }
    return true;
  }

  readPatternKey(position, index) {
    const token = this.tokens[position];
    if (this.punct(position, "...")) this.flag(index, "a rest pattern");
    else if (this.punct(position, "[")) this.flag(index, "a computed key in a pattern");
    else if (token.type === "name" || (token.type === "literal" && !token.escaped)) this.names.add(token.value);
    else if (token.type !== "literal") this.flag(index, "a key the scan cannot read in a pattern");
  }

  inList(start, index) {
    return this.punct(this.parent[start], "(") && (this.punct(start - 1, "(") || this.punct(start - 1, ","))
      && (this.punct(index + 1, ")") || this.punct(index + 1, ","));
  }

  // In a parameter list or a condition `use` keeps its name. As an argument it
  // is followed into the callee's local declaration.
  checkListEntry(start, index) {
    const open = this.parent[start];
    const head = this.isMember(open - 1) ? null : this.tokens[open - 1];
    if (head?.type === "name" && head.value === "with") return this.flag(index, "a with statement");
    if (head?.type === "name" && CONDITION_HEADS.has(head.value)) return undefined;
    if (this.isParameterList(open)) {
      return start === index ? undefined : this.flag(index, "a property in a parameter list");
    }
    const position = this.listEntries(open).findIndex((entry) => entry.includes(start));
    if (this.bindsAction(open, position)) return undefined;
    const declarations = this.calleeParameters(open);
    if (!declarations.length) return this.flag(index, "handed to a callee the scan cannot resolve");
    if (declarations.some((parameters) => parameters[position] !== "use")) {
      return this.flag(index, `handed to parameter ${position + 1} of ${this.tokens[open - 1].value} under another name`);
    }
    return undefined;
  }

  isMember(index) {
    return this.punct(index - 1, ".") || this.punct(index - 1, "?.");
  }

  // `(...)` declares parameters before `=>`, and before a `{` on the same
  // line or after `function`. A call followed by a block on a later line (a
  // statement ended by a line break) and a parent class built by a call
  // (`extends mixin(use) {`, `extends kit.mixin(use) {`) do not.
  isParameterList(open) {
    const close = this.pair[open];
    if (this.punct(close + 1, "=>")) return true;
    if (!this.punct(close + 1, "{") || this.isMember(open - 1) || this.inHeritage(open)) return false;
    return this.tokens[close + 1].line === this.tokens[close].line
      || this.nameAt(open - 1, "function") || this.nameAt(open - 2, "function");
  }

  // Whether `(` sits in the expression after `extends`: names, literals and
  // bracketed groups joined by dots, calls and indexes, such as
  // `kits["m"](a)(use)` or `new Factory(use)`. Any other punctuator, such as
  // the `{` of a class body or a statement end, ends the search.
  inHeritage(open) {
    for (let position = open - 1; position >= 0; position -= 1) {
      const token = this.tokens[position];
      if (token.type === "name" && token.value === "extends") return true;
      if (token.type !== "punct" || token.value === "." || token.value === "?.") continue;
      if (token.value !== ")" && token.value !== "]") return false;
      position = this.pair[position];
    }
    return false;
  }

  // The token indexes of each comma-separated entry of a bracketed list.
  listEntries(open) {
    const entries = [[]];
    for (let position = open + 1; position < this.pair[open]; position += 1) {
      if (this.parent[position] === open && this.punct(position, ",")) entries.push([]);
      else entries.at(-1).push(position);
    }
    return entries;
  }

  // A parameter that is one plain name gives that name; any other gives null.
  parameters(open) {
    return this.listEntries(open).map((entry) => (entry.length === 1 && this.nameAt(entry[0]) ? this.tokens[entry[0]].value : null));
  }

  calleeParameters(open) {
    if (!this.nameAt(open - 1)) return [];
    const callee = this.tokens[open - 1].value;
    if (callee === "super") return this.constructorParameters(this.enclosingClass(open)?.parent);
    if (this.nameAt(open - 2, "new")) return this.constructorParameters(callee);
    if (this.isMethodOfAnotherObject(open - 1)) return [];
    return this.declarationsNamed(callee).map((parameterOpen) => this.parameters(parameterOpen));
  }

  // `other.render(use)` may call a method declared in another file, so only a
  // plain call and `this.name(...)` resolve to a local declaration by name.
  isMethodOfAnotherObject(callee) {
    return this.isMember(callee) && (!this.nameAt(callee - 2, "this") || this.isMember(callee - 2));
  }

  // Function and method declarations: `name(...) {` not reached through a dot.
  declarationsNamed(name, within = null) {
    const found = [];
    this.tokens.forEach((token, index) => {
      if (token.type !== "name" || token.value !== name || !this.punct(index + 1, "(")) return;
      if (this.punct(index - 1, ".") || this.punct(index - 1, "?.") || this.nameAt(index - 1, "new")) return;
      if (within !== null && this.parent[index] !== within) return;
      if (this.isParameterList(index + 1) && this.punct(this.pair[index + 1] + 1, "{")) found.push(index + 1);
    });
    return found;
  }

  classes() {
    const found = [];
    this.tokens.forEach((token, index) => {
      if (token.type !== "name" || token.value !== "class" || !this.nameAt(index + 1)) return;
      const parent = this.nameAt(index + 2, "extends") && this.nameAt(index + 3) ? this.tokens[index + 3].value : null;
      const body = this.tokens.findIndex((candidate, position) => position > index && candidate.type === "punct"
        && candidate.value === "{" && this.parent[position] === this.parent[index]);
      found.push({ name: this.tokens[index + 1].value, parent, body });
    });
    return found;
  }

  enclosingClass(index) {
    return this.classes().filter(({ body }) => body < index && index < this.pair[body]).sort((a, b) => b.body - a.body)[0];
  }

  // A class without a constructor passes its arguments to its parent's.
  constructorParameters(className) {
    const declared = this.classes().find(({ name }) => name === className);
    if (!declared) return [];
    const constructors = this.declarationsNamed("constructor", declared.body);
    if (constructors.length) return constructors.map((open) => this.parameters(open));
    return declared.parent ? this.constructorParameters(declared.parent) : [];
  }
}

function scanUses(moduleSource) {
  return new UseScan(moduleSource).run();
}

// The undeclared action names, sorted, then every opaque use in source order.
function undeclaredUses(moduleSource, manifest) {
  const declared = new Set(manifest.requires);
  const { names, opaque } = scanUses(moduleSource);
  return [...[...names].filter((name) => !declared.has(name)).sort(), ...opaque];
}

module.exports = { scanUses, undeclaredUses };
