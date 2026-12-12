import { useCallback, useRef } from "react";

// Only the mounted editor owns the current view's navigation guard.
export function useLeaveGuard() {
  const guard = useRef<(() => boolean) | null>(null);
  const onLeaveGuard = useCallback((next: typeof guard.current) => {
    guard.current = next;
  }, []);
  const canLeave = () => guard.current?.() ?? true;
  return { canLeave, onLeaveGuard };
}
