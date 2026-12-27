import { useState } from "react";
import type { Card } from "../../src/genie/events.ts";
import type { ChatItem, ToolItem } from "./useGenie.ts";
import { describeTool, rupees } from "./words.ts";

/** The model is asked for plain text, but may still write a few bold marks. */
const plain = (text: string) => text.replace(/\*\*/g, "").trim();

function Tool({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false);
  const state = item.ok === undefined ? "running" : item.ok ? "done" : "refused";
  return (
    <li className={`tool ${state}`}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
          {state === "running" ? <circle cx="8" cy="8" r="5.5" /> : <path d={state === "done" ? "M3 8.5l3.2 3L13 4.8" : "M4 4l8 8M12 4l-8 8"} />}
        </svg>
        <span>{describeTool(item.name, item.input, item.output, item.ok)}</span>
        <small>{open ? "Hide" : "Details"}</small>
        <small className="time">{item.ms === undefined ? "" : `${(item.ms / 1000).toFixed(1)} s`}</small>
      </button>
      {open && <pre tabIndex={0}>{`${item.name}\n${JSON.stringify(item.input, null, 2)}\n\nResult\n${item.output === undefined ? "…" : JSON.stringify(item.output, null, 2)}`}</pre>}
    </li>
  );
}

export function Lines({ items, total }: { items: { dish_id: string; name: string; quantity: number; line_total: number }[]; total: number }) {
  return (
    <>
      <ul className="lines">
        {items.map((line) => <li key={line.dish_id}><span>{line.quantity} × {line.name}</span><span>{rupees(line.line_total)}</span></li>)}
      </ul>
      <p className="total"><span>Total</span><span>{rupees(total)}</span></p>
    </>
  );
}

type Act = { active: boolean; onSay: (message: string) => void; onChange: () => void };

function CardView({ card, text, active, onSay, onChange }: { card: Card; text: string } & Act) {
  const buttons = (yes: string, message: string, no: string) => active && (
    <div className="buttons">
      <button type="button" className="primary" onClick={() => onSay(message)}>{yes}</button>
      <button type="button" onClick={onChange}>{no}</button>
    </div>
  );
  switch (card.kind) {
    case "preview": {
      const { preview, warning } = card;
      return (
        <section className="card">
          <h3>Check your order</h3>
          <p className="muted">{preview.restaurant.name}</p>
          <Lines items={preview.items} total={preview.total} />
          <p className="muted">{preview.delivery.address ? `${preview.delivery.address}, ` : ""}{preview.delivery.city} · about {preview.eta_minutes} minutes · payment is simulated</p>
          {warning && <p className="warning">{warning}</p>}
          {buttons(`Place order, ${rupees(preview.total)}`, "Yes, place the order", "Change something")}
        </section>
      );
    }
    case "large":
      return (
        <section className="card">
          <h3>This order is above ₹2,000</h3>
          <p>The total is <strong>{rupees(card.total)}</strong>. Nothing has been ordered yet.</p>
          {buttons(`Yes, order for ${rupees(card.total)}`, "Yes, place the order", "Change something")}
        </section>
      );
    case "raise":
      return (
        <section className="card">
          <h3>Raise your limit?</h3>
          <p>{text.split(" Reply ")[0]}</p>
          {buttons("Yes, raise it", "Yes, raise the limit", "Keep my limit")}
        </section>
      );
    case "cancel":
      return (
        <section className="card">
          <h3>Cancel this order?</h3>
          <p className="muted">{card.order.restaurant.name}</p>
          <Lines items={card.order.items} total={card.order.total} />
          {buttons("Yes, cancel it", "Yes, cancel the order", "Keep the order")}
        </section>
      );
    case "placed":
      return <section className="card placed"><h3>Order placed</h3><p>{text}</p></section>;
    case "warning":
      return <p className="warning">{text}</p>;
  }
}

/** Tool calls that follow each other share one box. */
function grouped(items: ChatItem[]): (Exclude<ChatItem, ToolItem> | ToolItem[])[] {
  const groups: (Exclude<ChatItem, ToolItem> | ToolItem[])[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (item.type !== "tool") {
      if (item.type !== "genie" || plain(item.text)) groups.push(item);
    } else if (Array.isArray(last)) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

export function Messages({ items, busy, waiting, onSay, onChange }: {
  items: ChatItem[]; busy: boolean; waiting: boolean; onSay: (message: string) => void; onChange: () => void;
}) {
  const groups = grouped(items);
  return (
    <div className="messages" role="log" aria-label="Chat with Genie">
      {groups.map((group, index) => {
        if (Array.isArray(group)) return <ul key={index} className="tools">{group.map((item, at) => <Tool key={at} item={item} />)}</ul>;
        if (group.type === "user") return <p key={index} className="mine"><span className="hidden">You: </span>{group.text}</p>;
        if (group.type === "error") return <p key={index} className="problem">{group.text}</p>;
        if (!group.card) return <p key={index} className="theirs">{plain(group.text)}</p>;
        const active = waiting && !busy && index === groups.length - 1;
        return <CardView key={index} card={group.card} text={group.text} active={active} onSay={onSay} onChange={onChange} />;
      })}
      {busy && <p className="thinking" role="status">Genie is working…</p>}
    </div>
  );
}
