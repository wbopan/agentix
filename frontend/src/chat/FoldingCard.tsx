import { Component, createRef, type HTMLAttributes } from "react";
import { motionMs } from "./motion";

export type TrackCardFold = (el: HTMLElement, animation: Animation, duration: number, y: number) => void;

interface Props extends HTMLAttributes<HTMLDivElement> {
  open: boolean;
  trackFold: TrackCardFold;
}

interface Snapshot { rect: DOMRect; radius: string; y: number }

// React replaces the controls during commit. Measure before that mutation, including
// any user-resized fields or expanded details. Mounting a receipt has no snapshot.
export class FoldingCard extends Component<Props> {
  private box = createRef<HTMLDivElement>();
  private fold?: Animation;

  getSnapshotBeforeUpdate(prev: Props): Snapshot | null {
    const el = this.box.current;
    if (!prev.open || this.props.open || !el?.isConnected) return null;
    return { rect: el.getBoundingClientRect(), radius: getComputedStyle(el).borderRadius, y: window.scrollY };
  }

  componentDidUpdate(prev: Props, _state: unknown, snapshot: Snapshot | null) {
    if (!prev.open && this.props.open) {
      // Undo needs the full editor height before the next frame restores the caret.
      this.fold?.cancel();
      this.fold = undefined;
    }
    const el = this.box.current;
    if (!el || !snapshot) return;
    const duration = motionMs(260);
    const animation = window.SwarmMotion?.morphFrom(el, snapshot.rect, snapshot.radius, { duration, morphWidth: false });
    this.fold = animation ?? undefined;
    if (animation) this.props.trackFold(el, animation, duration, snapshot.y);
  }

  render() {
    const { open, trackFold, ...attrs } = this.props;
    return <div ref={this.box} {...attrs} />;
  }
}
