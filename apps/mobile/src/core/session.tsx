import type { MobileSession } from "@contracts";
import { File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import type { ReviewAction } from "./review";
import {
  expiredMessage,
  initialSession,
  SessionStore,
  type SessionState,
} from "./session-store";
import { ApiError, request, type RequestOptions } from "./transport";

const storageKey = "cospace.account.v1";
const storageOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

// Only a flag goes outside SecureStore, never a token or user ID.
function disconnectMarker() {
  return new File(Paths.document, "cospace-disconnect-pending");
}

const storage = {
  read: () => SecureStore.getItemAsync(storageKey, storageOptions),
  write: (value: string) =>
    SecureStore.setItemAsync(storageKey, value, storageOptions),
  remove: () => SecureStore.deleteItemAsync(storageKey, storageOptions),
  // File.exists can also be false on permission errors. info() reports them.
  isBlocked: () => disconnectMarker().info().exists,
  block: () => disconnectMarker().write("1"),
  unblock: () => {
    const marker = disconnectMarker();
    if (marker.info().exists) marker.delete();
  },
};

type SessionContextValue = SessionState & {
  restoring: boolean;
  retryStorage: () => Promise<void>;
  connect: (code: string) => Promise<void>;
  disconnect: () => Promise<void>;
  call: <T>(route: string, options?: RequestOptions) => Promise<T>;
  rememberReview: (
    id: string,
    action: ReviewAction,
    retry: boolean,
  ) => Promise<void>;
  clearReview: (id: string) => Promise<void>;
};

const SessionContext = createContext<SessionContextValue | null>(null);

function revoke(token: string) {
  return request("/mobile/session", { method: "DELETE" }, token);
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(initialSession);
  const [store] = useState(() => new SessionStore(storage, setState));
  const session = state.account?.session;

  useEffect(() => {
    void store.restore();
  }, [store]);

  useEffect(() => {
    if (!session) return;
    const timer = setTimeout(
      () => void store.forget(session.token, expiredMessage),
      Math.max(0, Date.parse(session.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [store, session]);

  const connect = useCallback(
    async (code: string) => {
      if (!store.canConnect) throw new Error("请先完成上一次连接的清理。");
      const next = await request<MobileSession>("/mobile/session", {
        method: "POST",
        body: { code },
      });
      try {
        await store.pair(next);
      } catch (error) {
        void revoke(next.token).catch(() => undefined);
        throw error;
      }
    },
    [store],
  );

  const disconnect = useCallback(async () => {
    if (session) await store.disconnect(session.token, revoke);
  }, [store, session]);

  const call = useCallback(
    async <T,>(route: string, options?: RequestOptions) => {
      if (!session || store.account?.session.token !== session.token) {
        throw new ApiError(expiredMessage, 401);
      }
      try {
        return await request<T>(route, options, session.token);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          await store.forget(session.token, expiredMessage);
        }
        throw error;
      }
    },
    [store, session],
  );

  const rememberReview = useCallback(
    async (id: string, action: ReviewAction, retry: boolean) => {
      if (!session) throw new ApiError(expiredMessage, 401);
      await store.rememberReview(session.token, id, action, retry);
    },
    [store, session],
  );

  const clearReview = useCallback(
    async (id: string) => {
      if (session) await store.clearReview(session.token, id);
    },
    [store, session],
  );

  return (
    <SessionContext.Provider
      value={{
        ...state,
        restoring: state.phase === "restoring",
        retryStorage: () => store.retry(),
        connect,
        disconnect,
        call,
        rememberReview,
        clearReview,
      }}
    >
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  const context = useContext(SessionContext);
  if (!context) throw new Error("Missing SessionProvider.");
  return context;
}
