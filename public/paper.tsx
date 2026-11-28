import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ClaimView } from "../lib/engine";
import { PenMark, STATUS_LABEL, type MarkKind } from "./marks";

/** The ruled exam sheet. It is the same sheet through the whole flow: you write on it, then it gets marked. */

export function kindOf(c: ClaimView, currentId: string | null): MarkKind {
  if (c.status !== "pending") return c.status;
  if (c.id !== currentId) return "pending";
  return c.probed ? "probing" : "current";
}

function Sheet({ name, meta, children }: { name: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <div className="sheet-stack">
      <div className="paper">
      <div className="paper-head">
        <span className="paper-name">
          Name <span className="hand">{name || " "}</span>
        </span>
        {meta}
      </div>
      {children}
      </div>
    </div>
  );
}

export function PaperEditor({
  value,
  onChange,
  name,
  words,
  enough,
}: {
  value: string;
  onChange: (v: string) => void;
  name: string;
  words: number;
  enough: boolean;
}) {
  return (
    <Sheet
      name={name}
      meta={<span className={`paper-meta${enough || !words ? "" : " is-short"}`}>{words ? `${words} words` : "Empty"}</span>}
    >
      <label className="sr-only" htmlFor="essay">
        Your essay
      </label>
      <textarea
        id="essay"
        className="paper-text paper-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Paste your essay, notes or assignment here."
        spellCheck={false}
      />
    </Sheet>
  );
}

export function MarkedPaper({ essay, claims, currentId, name }: { essay: string; claims: ClaimView[]; currentId: string | null; name: string }) {
  const body = useRef<HTMLDivElement>(null);
  const marks = useRef(new Map<string, HTMLElement>());
  const [tops, setTops] = useState<Record<string, number>>({});

  const measure = () => {
    const next: Record<string, number> = {};
    for (const [id, el] of marks.current) next[id] = el.offsetTop;
    setTops((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  };

  useLayoutEffect(measure, [essay, claims.length]);

  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    document.fonts?.ready.then(measure).catch(() => {});
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!currentId) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    marks.current.get(currentId)?.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
  }, [currentId]);

  const order = new Map(claims.map((c, i) => [c.id, i + 1]));

  return (
    <Sheet name={name}>
      <div className="paper-scroll">
        <div className="paper-body" ref={body}>
          <div className="paper-text">
            {pieces(essay, claims).map((p, i) =>
              p.claim ? (
                <mark
                  key={p.claim.id}
                  ref={(el) => {
                    if (el) marks.current.set(p.claim!.id, el);
                    else marks.current.delete(p.claim!.id);
                  }}
                  className={`claim enter is-${kindOf(p.claim, currentId)}`}
                  style={{ ["--d" as string]: `${(order.get(p.claim.id)! - 1) * 220}ms` }}
                  title={`${p.claim.title}: ${STATUS_LABEL[kindOf(p.claim, currentId)]}`}
                >
                  {p.text}
                </mark>
              ) : (
                <span key={`t${i}`}>{p.text}</span>
              ),
            )}
          </div>
          <div className="margin" aria-hidden="true">
            {claims.map((c) => {
              const top = tops[c.id];
              if (top === undefined) return null;
              const kind = kindOf(c, currentId);
              return (
                <div key={`${c.id}-${kind}`} className={`margin-mark is-${kind}`} style={{ top }}>
                  <PenMark kind={kind} n={order.get(c.id)} />
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </Sheet>
  );
}

function pieces(essay: string, claims: ClaimView[]): { text: string; claim?: ClaimView }[] {
  const ranges = claims
    .filter((c) => c.range)
    .map((c) => ({ c, s: c.range![0], e: c.range![1] }))
    .sort((a, b) => a.s - b.s);
  const out: { text: string; claim?: ClaimView }[] = [];
  let at = 0;
  for (const r of ranges) {
    if (r.s < at) continue; // overlapping quotes: keep the first
    if (r.s > at) out.push({ text: essay.slice(at, r.s) });
    out.push({ text: essay.slice(r.s, r.e), claim: r.c });
    at = r.e;
  }
  if (at < essay.length) out.push({ text: essay.slice(at) });
  return out;
}
