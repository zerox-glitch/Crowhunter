import { useCallback, useEffect, useRef, useState } from "react";
import type { ActivityEntry, AppState, EventRecord, GameEvent, Stats } from "../types";
import { api } from "./api";

export interface ReceivedGameEvent {
  event: GameEvent;
  sequence: number;
  completedKills: number;
}

export function useRealtime(role: "overlay" | "dashboard") {
  const [state, setState] = useState<AppState | null>(null);
  const [socketStatus, setSocketStatus] = useState<"connecting" | "open" | "closed">("connecting");
  const [gameEvent, setGameEvent] = useState<ReceivedGameEvent | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    let disposed = false;
    let retry = 0;
    let reconnectTimer: number | undefined;
    let socket: WebSocket | null = null;

    api<AppState>("/api/state")
      .then((initial) => {
        if (!disposed) setState(initial);
      })
      .catch(() => undefined);

    const connect = () => {
      if (disposed) return;
      setSocketStatus("connecting");
      const protocol = window.location.protocol === "https:" ? "wss" : "ws";
      socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
      socketRef.current = socket;

      socket.addEventListener("open", () => {
        retry = 0;
        setSocketStatus("open");
        socket?.send(JSON.stringify({ type: "hello", role }));
      });

      socket.addEventListener("message", (raw) => {
        let message: any;
        try {
          message = JSON.parse(raw.data);
        } catch {
          return;
        }
        if (message.type === "state") {
          setState(message.state as AppState);
        } else if (message.type === "stats") {
          setState((previous) =>
            previous ? { ...previous, stats: message.stats as Stats } : previous
          );
        } else if (message.type === "game:event") {
          sequence.current += 1;
          setGameEvent({
            event: message.event as GameEvent,
            sequence: sequence.current,
            completedKills: Number(message.completedKills ?? 0)
          });
        } else if (message.type === "activity") {
          setState((previous) =>
            previous
              ? {
                  ...previous,
                  activity: message.activity as ActivityEntry[],
                  recentEvents: message.recentEvents as EventRecord[]
                }
              : previous
          );
        }
      });

      socket.addEventListener("close", () => {
        setSocketStatus("closed");
        socketRef.current = null;
        if (disposed) return;
        const delay = Math.min(15_000, 500 * 2 ** Math.min(retry, 5));
        retry += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      });

      socket.addEventListener("error", () => socket?.close());
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close();
      socketRef.current = null;
    };
  }, [role]);

  const send = useCallback((message: unknown) => {
    const socket = socketRef.current;
    if (new URLSearchParams(window.location.search).has("debug")) {
      console.log("CROW_DEBUG send", JSON.stringify(message), "socket", socket?.readyState);
    }
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }, []);

  return { state, setState, socketStatus, gameEvent, send };
}
