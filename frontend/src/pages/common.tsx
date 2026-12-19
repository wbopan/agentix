// Empty and loading states shared by every section.
export const Empty = ({ title, sub }: { title: string; sub?: string | null }) => (
  <div className="empty"><span className="big">{title}</span>{sub ? <span>{sub}</span> : null}</div>
);
// Page transitions (DESIGN.md): the spinner shows only after --t-wait, and what replaces it fades in
// (main.tsx swaps a column whose `.waits` went away).
export const Loading = () => <div className="empty waits"><div className="spinner" /></div>;
