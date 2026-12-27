import { useEffect, useRef, useState, type FormEvent } from "react";
import { logIn, signUp, type User } from "./api.ts";
import { ALLERGENS, CITIES, DIETS } from "./words.ts";

export type AuthMode = "login" | "signup";

export function AuthDialog({ mode, note, onMode, onClose, onDone }: {
  mode: AuthMode; note: string; onMode: (mode: AuthMode) => void; onClose: () => void; onDone: (user: User) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [avoid, setAvoid] = useState<string[]>([]);
  const [none, setNone] = useState(false);

  // The dialog takes the focus, not its first field, so words still being typed don't land in the email.
  useEffect(() => { dialog.current!.showModal(); dialog.current!.focus(); }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { allergens: _boxes, ...form } = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setProblem("");
    try {
      onDone(await (mode === "login" ? logIn(form) : signUp({ ...form, allergens: avoid, no_allergies: none ? "on" : "" })));
    } catch (error) {
      setProblem((error as Error).message);
      setBusy(false);
    }
  }

  const change = (next: AuthMode) => { setProblem(""); onMode(next); };
  const isLogin = mode === "login";
  return (
    <dialog ref={dialog} className="auth" tabIndex={-1} aria-labelledby="auth-title" onClose={onClose}
      onClick={(event) => { if (event.target === dialog.current) dialog.current!.close(); }}>
      <form onSubmit={submit}>
        <div className="row">
          <h2 id="auth-title">{isLogin ? "Log in to Twiggy" : "Create your account"}</h2>
          <button type="button" className="icon" aria-label="Close" onClick={() => dialog.current!.close()}>
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><path d="M4 4l10 10M14 4L4 14" /></svg>
          </button>
        </div>
        <p className="muted">{note}</p>
        <label className="field">Email<input name="email" type="email" autoComplete="email" required maxLength={254} /></label>
        <label className="field">
          <span>Password{!isLogin && <small> (at least 8 characters)</small>}</span>
          <input name="password" type="password" required minLength={isLogin ? 1 : 8} maxLength={200} autoComplete={isLogin ? "current-password" : "new-password"} />
        </label>
        {!isLogin && <>
          <label className="field">Diet
            <select name="diet" required defaultValue="">
              <option value="" disabled>Choose your diet</option>
              {Object.entries(DIETS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <fieldset>
            <legend>Allergies</legend>
            <div className="choices">
              {ALLERGENS.map(({ id, name }) => (
                <label key={id} className="chip">
                  <input type="checkbox" name="allergens" checked={avoid.includes(id)} onChange={(event) => {
                    setNone(false);
                    setAvoid(event.target.checked ? [...avoid, id] : avoid.filter((other) => other !== id));
                  }} />{name}
                </label>
              ))}
              <label className="chip"><input type="checkbox" checked={none} onChange={(event) => { setNone(event.target.checked); setAvoid([]); }} />none of these</label>
            </div>
          </fieldset>
          <label className="field">City
            <select name="city" required defaultValue="">
              <option value="" disabled>Choose your city</option>
              {CITIES.map((city) => <option key={city}>{city}</option>)}
            </select>
          </label>
          <label className="field">Delivery address<input name="address" autoComplete="street-address" required maxLength={300} /></label>
          <label className="field"><span>Usual budget for an order, in ₹ <small>(optional)</small></span><input name="budget" type="number" inputMode="numeric" min="1" step="1" /></label>
        </>}
        {problem && <p className="problem" role="alert">{problem}</p>}
        <button className="primary" disabled={busy}>{busy ? "One moment…" : isLogin ? "Log in" : "Create account"}</button>
        <p className="muted switch">
          {isLogin ? "New to Twiggy? " : "Already have an account? "}
          <button type="button" className="link" onClick={() => change(isLogin ? "signup" : "login")}>{isLogin ? "Create an account" : "Log in"}</button>
        </p>
      </form>
    </dialog>
  );
}
