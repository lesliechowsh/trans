import { useEffect, useState } from "react";

/** Create (and revoke) an object URL for a Blob, safely under jsdom/SSR. */
export function useObjectUrl(blob?: Blob): string | undefined {
  const [url, setUrl] = useState<string | undefined>(undefined);

  // Create inside the effect so React StrictMode's setup → cleanup → setup
  // sequence produces a live URL, not a revoked one from useMemo. The state
  // update is intentional: the URL is an external-system handle.
  useEffect(() => {
    if (!blob || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- releasing an external handle
      setUrl(undefined);
      return;
    }
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => {
      try {
        URL.revokeObjectURL(next);
      } catch {
        /* ignore */
      }
    };
  }, [blob]);

  return url;
}
