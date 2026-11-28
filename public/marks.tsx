import type { ClaimStatus } from "../lib/exam";

/** Hand-drawn pen marks, the way a teacher marks a paper. Each stroke draws itself in once. */

export type MarkKind = ClaimStatus | "current" | "probing";

export function PenMark({ kind, n }: { kind: MarkKind; n?: number }) {
  switch (kind) {
    case "pass":
      return (
        <svg className="pen pen-pass" viewBox="0 0 36 32" aria-hidden="true">
          <path pathLength={100} d="M4 17.5c3 2.2 5.4 5.4 7.6 9.3C15.7 17.6 22 9.6 32 4" />
        </svg>
      );
    case "fail":
      return (
        <svg className="pen pen-fail" viewBox="0 0 36 32" aria-hidden="true">
          <path pathLength={100} d="M7 5.5c6 6.4 14 14.6 22.5 21.5" />
          <path pathLength={100} d="M29 5c-7.6 6.2-14.6 13.6-21.5 22" />
        </svg>
      );
    case "shaky":
      return (
        <svg className="pen pen-shaky" viewBox="0 0 36 32" aria-hidden="true">
          <path pathLength={100} d="M3 17c3.5-7 6.5 6.5 10.2-.4s6.6 6.6 10.2-.2 6.3 6.2 9.6-1.4" />
        </svg>
      );
    case "probing":
      return (
        <svg className="pen pen-probing" viewBox="0 0 36 32" aria-hidden="true">
          <path pathLength={100} d="M11.5 10.5c.4-4.4 4.2-6.6 7.8-6.1 4.1.6 6.3 4.4 4.6 7.9-1.4 2.9-5.6 3.9-5.8 8.2" />
          <path pathLength={100} d="M18.1 26.2l.1.6" />
        </svg>
      );
    case "untested":
      return (
        <svg className="pen pen-untested" viewBox="0 0 36 32" aria-hidden="true">
          <path pathLength={100} d="M9 16.5h18" />
        </svg>
      );
    case "current":
      return (
        <span className="pen-num is-current" aria-hidden="true">
          <svg className="pen pen-ring" viewBox="0 0 40 36">
            <path pathLength={100} d="M21 4.5C10.6 3.4 4.1 10 4.6 18.6c.5 8 7.7 13.4 16 12.8 8.5-.6 14.8-6.8 14.4-14.4C34.5 8.9 27.4 3.8 18 5.6" />
          </svg>
          <b>{n}</b>
        </span>
      );
    default:
      return (
        <span className="pen-num" aria-hidden="true">
          <b>{n}</b>
        </span>
      );
  }
}

export const STATUS_LABEL: Record<MarkKind, string> = {
  pending: "Up next",
  current: "Asking now",
  probing: "Wants more",
  pass: "Defended",
  shaky: "Shaky",
  fail: "Couldn't explain",
  untested: "Not reached",
};
