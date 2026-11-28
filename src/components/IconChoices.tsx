"use client";

import { Children, useLayoutEffect, useRef, useState, type ReactNode } from "react";

const ITEM = 52;
const GAP = 8;

/**
 * Icon grid that never shows more than two rows while it is folded.
 * When there are more choices than fit, the last slot of the second row
 * is a … button. Opening it reveals the rest.
 */
export default function IconChoices({
  count,
  children,
}: {
  count: number;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [cols, setCols] = useState(1);
  const items = Children.toArray(children);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      const next = Math.max(1, Math.floor((width + GAP) / (ITEM + GAP)));
      setCols((cur) => (cur === next ? cur : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [count]);

  const slots = Math.max(1, cols * 2);
  const folded = !open && items.length > slots;
  const shown = folded ? items.slice(0, slots - 1) : items;

  return (
    <div ref={ref} className={`icon-choices mb-2 ${open ? "is-open" : ""}`}>
      {shown}
      {folded || open ? (
        <button
          type="button"
          className="icon-pick icon-more"
          title={open ? "Show fewer icons" : "Show more icons"}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "–" : "…"}
        </button>
      ) : null}
    </div>
  );
}
