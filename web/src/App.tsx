import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { getUser, logOut, type User } from "./api.ts";
import { AuthDialog, type AuthMode } from "./AuthDialog.tsx";
import { Messages } from "./Chat.tsx";
import { isRecent, Side } from "./Side.tsx";
import { hasEnded, useGenie } from "./useGenie.ts";
import { HEADINGS, rupees } from "./words.ts";

const IDEAS = ["Something spicy under ₹300 in 30 minutes", "Dinner for two under ₹800", "A light vegetarian lunch"];
const WHY = "Genie uses your diet, allergies and address to order safely, so you need an account first.";
const EXPIRED = "Your login has ended. Please log in again.";

export function App() {
  /** Undefined until the server has answered. */
  const [user, setUser] = useState<User | null>();
  const [auth, setAuth] = useState<{ mode: AuthMode; note: string }>();
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const sheet = useRef<HTMLDialogElement>(null);
  const main = useRef<HTMLElement>(null);

  const genie = useGenie(user ?? null, () => { setUser(null); setAuth({ mode: "login", note: EXPIRED }); });
  const { items, cart, order, busy } = genie;
  const started = items.length > 0;
  const isVisitor = user === null;

  useEffect(() => {
    getUser().then(setUser).catch((error: Error) => { setUser(null); setProblem(error.message); });
  }, []);

  const last = items.at(-1);
  const growth = last && "text" in last ? last.text.length : 0;
  useEffect(() => { if (started) main.current!.scrollTop = main.current!.scrollHeight; }, [started, items.length, growth, busy, genie.waiting]);
  useEffect(() => {
    const { current } = box;
    if (!current) return;
    current.style.height = "auto";
    current.style.height = `${Math.min(current.scrollHeight, 160)}px`;
  }, [draft, started]);

  const ask = (mode: AuthMode = "login") => setAuth({ mode, note: draft ? `${WHY} Your message is kept.` : WHY });

  function say(message: string) {
    if (!message.trim() || busy || user === undefined) return;
    if (isVisitor) return ask();
    setDraft("");
    void genie.send(message.trim());
  }

  function onKey(event: KeyboardEvent) {
    if (isVisitor) {
      const types = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
      if (!types && event.key !== "Enter") return;
      event.preventDefault();
      return ask();
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      say(draft);
    }
  }

  function signedIn(next: User) {
    setAuth(undefined);
    setProblem("");
    setUser(next);
    setTimeout(() => box.current?.focus());
  }

  async function leave() {
    try {
      await logOut();
      setDraft("");
      setUser(null);
    } catch (error) {
      setProblem((error as Error).message);
    }
  }

  const side = <Side user={user ?? null} cart={cart} order={order} limits={genie.limits} onOrder={genie.setOrder} />;
  const count = cart.items.reduce((sum, line) => sum + line.quantity, 0);
  const activeOrder = order && isRecent(order) && !hasEnded(order) ? order : null;

  return (
    <div className="page">
      <header>
        <p className="brand">Twiggy <span>Genie</span></p>
        {user && <p className="address">Deliver to {user.address ? `${user.address}, ` : ""}{user.city}</p>}
        {user && (
          <div className="buttons">
            {started && <button type="button" onClick={() => { genie.newChat(); box.current?.focus(); }}>New chat</button>}
            <button type="button" onClick={leave}>Log out</button>
          </div>
        )}
      </header>

      <div className="body">
        <main ref={main} className={started ? "chatting" : "welcome"}>
          {started
            ? <Messages items={items} busy={busy} waiting={genie.waiting} onSay={say} onChange={() => box.current?.focus()} />
            : <h1>Tell Genie what you feel like eating</h1>}
          <div className="ask">
            {isVisitor && (
              <div className="login">
                <button type="button" className="primary" onClick={() => ask("login")}>Log in</button>
                <button type="button" onClick={() => ask("signup")}>Create an account</button>
              </div>
            )}
            {problem && <p className="problem" role="alert">{problem}</p>}
            {(count > 0 || activeOrder) && (
              <button type="button" className="cartbar" onClick={() => sheet.current!.showModal()}>
                <span>{activeOrder ? HEADINGS[activeOrder.status] : `View cart, ${count} ${count === 1 ? "item" : "items"}`}</span>
                <span>{activeOrder ? "Track" : rupees(cart.total)}</span>
              </button>
            )}
            <form className="composer" onSubmit={(event) => { event.preventDefault(); say(draft); }}>
              <label className="hidden" htmlFor="message">Message to Genie</label>
              <textarea id="message" ref={box} rows={1} maxLength={2000} value={draft} readOnly={isVisitor}
                placeholder={isVisitor ? "Log in to message Genie" : "Message Genie"} aria-describedby={isVisitor ? "why" : undefined}
                onChange={(event) => setDraft(event.target.value)} onKeyDown={onKey} onClick={() => { if (isVisitor) ask(); }} />
              {busy
                ? <button type="button" className="send" aria-label="Stop" onClick={genie.stop}><svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><rect x="4" y="4" width="10" height="10" rx="2" /></svg></button>
                : <button className="send" aria-label="Send" disabled={!isVisitor && !draft.trim()}><svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><path d="M9 15V3M4 8l5-5 5 5" /></svg></button>}
            </form>
            {isVisitor && <p id="why" className="hidden">{WHY}</p>}
            {!started && (
              <ul className="ideas">
                {IDEAS.map((idea) => (
                  <li key={idea}><button type="button" onClick={() => {
                    setDraft(idea);
                    if (isVisitor) setAuth({ mode: "login", note: `${WHY} Your message is kept.` });
                    else box.current?.focus();
                  }}>{idea}</button></li>
                ))}
              </ul>
            )}
          </div>
        </main>
        <aside>{side}</aside>
      </div>

      <dialog ref={sheet} className="sheet" aria-label="Cart and order">
        <button type="button" onClick={() => sheet.current!.close()}>Close</button>
        {side}
      </dialog>
      {auth && <AuthDialog {...auth} onMode={(mode) => setAuth({ ...auth, mode })} onClose={() => setAuth(undefined)} onDone={signedIn} />}
    </div>
  );
}
