// An icon from ui.ts's set, as an element.
import { P } from "./ui";

export function Ic({ name, size = 16, color = "currentColor", sw = 1.8, className }: { name: string; size?: number; color?: string; sw?: number; className?: string }) {
  return (
    <svg aria-hidden="true" className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color}
      strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" dangerouslySetInnerHTML={{ __html: P[name] }} />
  );
}
