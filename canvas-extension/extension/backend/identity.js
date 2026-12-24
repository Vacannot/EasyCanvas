// identity.js: is the person signed in to Canvas the one whose courses the app holds? The browser's login can change at
// any time (a shared computer), and a hand-in, a quiz attempt or a group change goes out as whoever is signed in. So
// this is asked right before each of them, and before a sync stores anything.
import { CanvasError, SetupError } from "./errors.js";

/** An error unless `me` (Canvas's users/self) is the app's person. nothing: what that means ("nothing was synced"). */
export function samePerson(cache, me, nothing) {
  const account = cache.getState("account");
  if (!account) {
    throw new SetupError(`The app isn't connected to Canvas yet, so ${nothing}. Connect it on the setup screen first.`);
  }
  if (!me?.id) throw new SetupError(`Canvas didn't say who is signed in, so ${nothing}. Try again in a while.`);
  if (me.id !== account.id) {
    throw new SetupError(`You're signed in to Canvas as ${me.short_name || me.name || "somebody else"}, but the app ` +
      `holds ${account.name || "another person"}'s courses, so ${nothing}. Sign in to Canvas as ` +
      `${account.name || "that person"}, or use Settings → Forget my data first.`);
  }
}

/** Asks Canvas who is signed in, right before a change. If that can't be found out, the change isn't made either. */
export async function checkPerson(cache, api, nothing = "nothing was changed in Canvas") {
  let me;
  try {
    me = await api.get("users/self");
  } catch (e) {
    if (!(e instanceof CanvasError)) throw e; // signed out
    throw new SetupError(`Canvas didn't say who is signed in (${Number.isInteger(e.status) ? `error ${e.status}`
      : "no answer"}), so ${nothing}. Check your internet connection and try again.`);
  }
  samePerson(cache, me, nothing);
}

/** Is this Canvas row (a submission, a quiz attempt) the app's person's? One without a user_id can't tell: yes. */
export const isMine = (cache, row) => (row?.user_id ?? null) === null || row.user_id === cache.getState("account")?.id;
