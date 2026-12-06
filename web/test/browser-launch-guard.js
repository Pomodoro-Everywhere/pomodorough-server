"use strict";

// Recognises a web test file that launches a real browser, directly or
// through a child process (R55-S06 L3 and LD). The runner must list every such
// file in BROWSER_LEGS; web/web-test-runner.test.js checks that against the
// real tree. The guard reads source text, so it is a heuristic: the fixtures
// in browser-launch-forms.js name every form it knows.

// One JavaScript token that can hide code: a comment, a string or template
// literal (without nested templates), or a regex literal.
const LEXEME = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|\/(?![*/])(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/g;

// A slash at the start of the file or after one of these starts a regex
// literal; anywhere else it divides.
function startsRegex(text, offset) {
  const before = text.slice(0, offset).trimEnd();
  return before === "" || /(?:[(,=:[!&|?{};]|\breturn|\btypeof)$/.test(before.slice(-8));
}

// Splits source into code and string values. Comments are dropped, regex
// literals become `/re/`, and each string or template literal becomes the
// placeholder `"<index>"` into `strings`.
function scanSource(text) {
  const strings = [];
  const lexemes = new RegExp(LEXEME);
  let code = "";
  let copied = 0;
  for (let match = lexemes.exec(text); match !== null; match = lexemes.exec(text)) {
    const [lexeme] = match;
    const isComment = lexeme.startsWith("//") || lexeme.startsWith("/*");
    if (lexeme.startsWith("/") && !isComment && !startsRegex(text, match.index)) {
      lexemes.lastIndex = match.index + 1;
      continue;
    }
    const isRegex = !isComment && lexeme.startsWith("/");
    if (!isComment && !isRegex) strings.push(lexeme.slice(1, -1));
    const kept = isComment ? " " : isRegex ? "/re/" : `"${strings.length - 1}"`;
    code += text.slice(copied, match.index) + kept;
    copied = lexemes.lastIndex;
  }
  code += text.slice(copied);
  // `chromium["launch"]` reads as `chromium.launch`.
  const dotted = code.replace(/\[\s*"(\d+)"\s*\]/g, (access, index) => (/^\w+$/.test(strings[index]) ? `.${strings[index]}` : access));
  return { code: dotted, strings };
}

// Each `"<index>"` placeholder in a match, as its string value.
const valuesIn = (match, strings) => [...match.matchAll(/"(\d+)"/g)].map(([, index]) => strings[index]);

// String values passed first to a child-process call, with the string
// elements of an argument array that follows directly.
function childCommands({ code, strings }) {
  const calls = code.matchAll(/\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(\s*("\d+")(?:\s*,\s*\[([^\]]*)\])?/g);
  return [...calls].map(([, command, list = ""]) => valuesIn(command + list, strings));
}

// Consecutive string elements, as in `["-run", "^TestBrowserX"]`.
function stringPairs({ code, strings }) {
  return [...code.matchAll(/(?="(\d+)"\s*,\s*"(\d+)")/g)].map(([, first, second]) => [strings[first], strings[second]]);
}

const BROWSER_RUN = /^\^?TestBrowser/;
const PLAYWRIGHT_LAUNCH = /\b(?:chromium|firefox|webkit)\s*\.\s*launch\w*\s*\(/;
const DESTRUCTURED_LAUNCH = /\{[^{}]*\blaunch\w*\b[^{}]*\}\s*=\s*[^;\n]*\b(?:chromium|firefox|webkit)\b/;
const NODE_CHILD = /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*process\.execPath\b|\bfork\s*\(/;
const BROWSER_SCRIPT = /scripts\/[\w.-]*browser[\w.-]*\.c?js$/;

// A Go browser leg runs `go test -run [^]TestBrowser...`, as an argument list
// (inline or in a variable) or as one shell command.
function goBrowserTest(source) {
  const commands = childCommands(source);
  if (commands.some(([command]) => /^go test\b.*\s-run[= ]\^?TestBrowser/.test(command))) return true;
  if (!commands.some(([command]) => command === "go")) return false;
  const runPair = stringPairs(source).some(([flag, name]) => flag === "-run" && BROWSER_RUN.test(name));
  return runPair || source.strings.some((value) => /^-run=\^?TestBrowser/.test(value));
}

// `npx playwright test` as an argument list or as one shell command.
function runsPlaywrightTest(source) {
  return childCommands(source).some((words) => /^(?:npx\s+)?playwright\s+test\b/.test(words[0])
    || (words[0] === "npx" && words[1] === "playwright" && words[2] === "test"));
}

function launchesBrowser(text) {
  const source = scanSource(text);
  if (PLAYWRIGHT_LAUNCH.test(source.code) || DESTRUCTURED_LAUNCH.test(source.code)) return true;
  if (goBrowserTest(source) || runsPlaywrightTest(source)) return true;
  return NODE_CHILD.test(source.code) && source.strings.some((value) => BROWSER_SCRIPT.test(value));
}

const runsGoBrowserTest = (text) => goBrowserTest(scanSource(text));

module.exports = { launchesBrowser, runsGoBrowserTest };
