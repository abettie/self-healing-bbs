import { useCallback, useEffect, useRef, useState } from 'react';

export const useAsyncAction = () => {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const running = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // isMounted は、画面を離れた後に移動させないための確認に使う
  const run = useCallback(async (action: (isMounted: () => boolean) => Promise<unknown>) => {
    // 再描画より前の連打は、disabled では防げない
    if (running.current) return;
    running.current = true;
    setPending(true);
    setError(null);
    try {
      await action(() => mounted.current);
    } catch (caught) {
      setError(caught);
    } finally {
      running.current = false;
      setPending(false);
    }
  }, []);

  return { run, pending, error };
};
