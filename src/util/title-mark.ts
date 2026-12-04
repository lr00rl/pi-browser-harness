// The title prefixes on tabs the harness owns, so the user can tell agent tabs from their own at a glance in the tab
// strip: working, and waiting for the user (a handoff). Borrowed tabs are the user's and are never marked.
import { safeJs } from "./js-template";

export const OWNED_MARK = "\u{1F7E2} ";
export const HANDOFF_MARK = "\u{1F7E1} ";

// A page expression that puts `mark` in front of the title, replacing whichever harness mark is there, or removes the
// mark when `mark` is null. The title is only written when it changes, so a page watching its title sees nothing.
export const titleMarkExpression = (mark: string | null): string => safeJs`(function (marks, mark) {
  var t = document.title;
  for (var i = 0; i < marks.length; i++) if (t.indexOf(marks[i]) === 0) t = t.slice(marks[i].length);
  var next = (mark || "") + t;
  if (document.title !== next) document.title = next;
})(${[OWNED_MARK, HANDOFF_MARK]}, ${mark})`;
