"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { settle, waitFor } = require("./test/ux-view-fixture.js");
const { mergeFixture, titles, shownNotice, beginRename, pressEnter } = require("./test/rename-merge-fixture.js");

// R55-W20: the composer refuses a blank task name with the sentence a blank
// rename draft shows, "Enter a printable task name.". Before the fix the
// composer showed it under the shared task kind, so a rename that landed left
// it on screen while it cleared the same sentence from a blank rename draft.
// Every blank-name refusal now shares one notice kind and one answer: a task
// title that is saved after it. Other composer refusals keep their kind.

const BLANK = "Enter a printable task name.";
const TOO_LONG = "Task name is too long.";

// Names the composer refuses as blank: one the page refuses before Core is
// asked, and one only Core refuses (a zero-width space is no whitespace to
// String.prototype.trim).
const BLANK_NAMES = { "spaces only": "   ", "a zero-width space": "​" };

async function submitComposer(current, name) {
  current.elements.taskInput.value = name;
  current.elements.taskForm.requestSubmit();
  await settle();
}

async function sendRename(current, title, draft) {
  const sent = current.renames.length;
  pressEnter(current, beginRename(current, title, draft));
  await waitFor(() => current.renames.length === sent + 1, "the rename intent");
  return current.renames[sent].result;
}

async function landRename(current, title, draft) {
  assert.equal(await sendRename(current, title, draft), true);
  await settle();
  assert.equal(titles(current).includes(draft), true, "the rename landed");
}

function assertNoticeCleared(current) {
  assert.equal(shownNotice(current), null);
  assert.equal(current.elements.notice.hidden, true, "the alert region is hidden");
}

for (const [label, name] of Object.entries(BLANK_NAMES)) {
  test(`R55-W20 a rename that lands clears the composer's blank-name notice (${label})`, async (t) => {
    const current = await mergeFixture(t);
    await submitComposer(current, name);
    assert.equal(shownNotice(current), BLANK);
    assert.equal(titles(current).includes(name), false, "nothing was added");
    await landRename(current, "Mid task", "Mid renamed");
    assertNoticeCleared(current);
  });
}

// The notice answers the attempt: a rename committed before the composer
// refused the blank name does not answer it, as for a blank rename draft.
test("R55-W20 a rename committed before the composer's blank name leaves its notice", async (t) => {
  const current = await mergeFixture(t);
  current.state.actionLocked = true;
  const landed = sendRename(current, "Mid task", "Mid renamed");
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  await submitComposer(current, "   ");
  assert.equal(shownNotice(current), BLANK);
  current.state.actionLocked = false;
  assert.equal(await landed, true);
  await settle();
  assert.equal(shownNotice(current), BLANK, "the later blank name is not answered");
  await landRename(current, "Zulu", "Zulu renamed");
  assertNoticeCleared(current);
});

// A blank rename draft and a blank composer name are one notice: the later
// one replaces the earlier, and one saved rename answers it.
test("R55-W20 a blank rename draft after the composer's blank name is answered once", async (t) => {
  const current = await mergeFixture(t);
  await submitComposer(current, "   ");
  pressEnter(current, beginRename(current, "Alpha", "   "));
  await settle();
  assert.equal(shownNotice(current), BLANK);
  await landRename(current, "Zulu", "Zulu renamed");
  assertNoticeCleared(current);
});

// A name that is too long is no blank name: a rename leaves its notice.
test("R55-W20 a rename that lands keeps the composer's too-long notice", async (t) => {
  const current = await mergeFixture(t);
  await submitComposer(current, "€".repeat(171));
  assert.equal(shownNotice(current), TOO_LONG);
  await landRename(current, "Mid task", "Mid renamed");
  assert.equal(shownNotice(current), TOO_LONG);
});

test("R55-W20 an added task clears the composer's blank-name notice", async (t) => {
  const current = await mergeFixture(t);
  await submitComposer(current, "   ");
  assert.equal(shownNotice(current), BLANK);
  current.elements.taskInput.value = "Fresh task";
  current.elements.taskForm.requestSubmit();
  await waitFor(() => titles(current).includes("Fresh task"), "the added task");
  await settle();
  assertNoticeCleared(current);
  assert.equal(current.elements.taskInput.value, "");
});
