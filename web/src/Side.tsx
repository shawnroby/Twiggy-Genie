import { useState } from "react";
import type { Order } from "../../src/genie/events.ts";
import type { ChatLimits } from "../../src/genie/limits.ts";
import { cancelOrder, type Cart, type User } from "./api.ts";
import { Lines } from "./Chat.tsx";
import { clock, HEADINGS, limitsInUse, STEPS } from "./words.ts";

function OrderStatusView({ order, onOrder }: { order: Order; onOrder: (order: Order) => void }) {
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState("");
  const reached = STEPS.findIndex(([status]) => status === order.status);

  async function cancel() {
    try {
      onOrder(await cancelOrder(order.id));
    } catch (error) {
      setProblem((error as Error).message);
    }
    setAsking(false);
  }

  return (
    <section aria-label="Your order">
      <h2 role="status">{HEADINGS[order.status]}</h2>
      <p className="muted">{order.restaurant.name}</p>
      {order.status !== "CANCELLED" && (
        <ol className="steps">
          {STEPS.map(([status, name], index) => {
            const at = order.history.find((event) => event.status === status)?.at;
            const time = at ? clock(at) : status === "DELIVERED" && order.estimated_delivery_at ? `about ${clock(order.estimated_delivery_at)}` : "";
            return (
              <li key={status} className={index < reached || order.status === "DELIVERED" ? "past" : index === reached ? "now" : ""} aria-current={index === reached ? "step" : undefined}>
                <span>{name}</span><span>{time}</span>
              </li>
            );
          })}
        </ol>
      )}
      <Lines items={order.items} total={order.total} />
      {problem && <p className="problem" role="alert">{problem}</p>}
      {order.can_cancel && (asking
        ? <div className="buttons">
            <button type="button" className="danger" onClick={cancel}>Yes, cancel it</button>
            <button type="button" onClick={() => setAsking(false)}>Keep the order</button>
          </div>
        : <button type="button" onClick={() => setAsking(true)}>Cancel order</button>)}
      {(order.status === "PREPARING" || order.status === "OUT_FOR_DELIVERY") && <p className="muted">Cooking has started, so this order can't be cancelled.</p>}
    </section>
  );
}

const RECENT = 2 * 60 * 60 * 1000;
export const isRecent = (order: Order) => Date.now() - Date.parse(order.placed_at) < RECENT;

export function Side({ user, cart, order, limits, onOrder }: {
  user: User | null; cart: Cart; order: Order | null; limits: ChatLimits; onOrder: (order: Order) => void;
}) {
  const inUse = user ? limitsInUse(user, limits) : [];
  return (
    <>
      {order && isRecent(order) && <OrderStatusView order={order} onOrder={onOrder} />}
      <section aria-label="Your cart">
        <h2>Your cart</h2>
        {cart.items.length === 0
          ? <p className="muted">{user ? "Your cart is empty. Dishes appear here as Genie adds them." : "Dishes appear here as Genie adds them."}</p>
          : <>
              <p className="muted">{cart.restaurant?.name}{cart.eta_minutes ? ` · about ${cart.eta_minutes} minutes` : ""}</p>
              <Lines items={cart.items} total={cart.total} />
              {cart.problems.map((problem, index) => <p key={index} className="warning">{problem.message}</p>)}
            </>}
      </section>
      {user && (
        <section aria-label="Limits">
          <h2>Limits Genie is using</h2>
          {inUse.length === 0 ? <p className="muted">None. Tell Genie about a price, a time or anything you avoid.</p>
            : <ul className="limits">{inUse.map((limit) => <li key={limit}>{limit}</li>)}</ul>}
        </section>
      )}
    </>
  );
}
